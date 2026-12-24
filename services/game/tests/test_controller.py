import unittest

from priestess_game.adapters import AgentProposer, ArknightsScreen, NotBuiltError
from priestess_game.controller import Action, Control, GameController, Observation, StepOutcome


class FakeGame:
    """Plays all four roles. `hooks` run in the middle of a stage, as a user's click would."""

    def __init__(self):
        self.now = 1000.0
        self.log = []
        self.hooks = {}
        self.verified = True
        self.action = Action("deploy", {"tile": [3, 4]}, "operator on tile")

    def _at(self, stage):
        self.log.append(stage)
        if hook := self.hooks.get(stage):
            hook()

    async def observe(self):
        seen = Observation(self.now, {})
        self._at("observe")
        return seen

    async def propose(self, observation):
        self._at("propose")
        return self.action

    async def execute(self, action):
        self._at("execute")

    def abort(self):
        self.log.append("abort")

    async def verify(self, action, before, after):
        self._at("verify")
        return self.verified


class ControllerRules(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.game = g = FakeGame()
        self.controller = GameController(
            g, g, g, g, max_observation_age_ms=2000, max_consecutive_failures=2, clock=lambda: g.now
        )

    async def test_one_step_observes_proposes_executes_and_verifies(self):
        self.controller.start()
        self.assertEqual(await self.controller.step(), StepOutcome.VERIFIED)
        self.assertEqual(self.game.log, ["observe", "propose", "execute", "observe", "verify"])

    async def test_does_nothing_until_started(self):
        self.assertEqual(await self.controller.step(), StepOutcome.NOT_RUNNING)
        self.assertEqual(self.game.log, [])

    async def test_user_control_during_a_proposal_prevents_the_action(self):
        for name in ("pause", "take_over", "stop"):
            with self.subTest(name):
                self.setUp()
                self.controller.start()
                self.game.hooks["propose"] = getattr(self.controller, name)
                self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
                self.assertNotIn("execute", self.game.log)

    async def test_pause_then_resume_during_a_proposal_still_discards_it(self):
        self.controller.start()
        self.game.hooks["propose"] = lambda: (self.controller.pause(), self.controller.resume())
        self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
        self.assertNotIn("execute", self.game.log)

    async def test_taking_over_during_an_action_aborts_input(self):
        self.controller.start()
        self.game.hooks["execute"] = self.controller.take_over
        self.assertEqual(await self.controller.step(), StepOutcome.UNVERIFIED)
        self.assertEqual(self.game.log[-1], "abort")

    async def test_stale_observation_is_not_acted_on(self):
        self.controller.start()
        self.game.hooks["propose"] = lambda: setattr(self.game, "now", self.game.now + 2001)
        self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
        self.assertNotIn("execute", self.game.log)

    async def test_may_decide_to_wait(self):
        self.controller.start()
        self.game.action = None
        self.assertEqual(await self.controller.step(), StepOutcome.NOTHING_TO_DO)

    async def test_repeated_failures_stop_her(self):
        self.controller.start()
        self.game.verified = False
        self.assertEqual(await self.controller.step(), StepOutcome.FAILED)
        self.assertEqual(self.controller.control, Control.RUNNING)
        self.assertEqual(await self.controller.step(), StepOutcome.FAILED)
        self.assertEqual(self.controller.control, Control.STOPPED)

    async def test_an_adapter_error_stops_her(self):
        def broken():
            raise OSError("window lost")

        self.controller.start()
        self.game.hooks["execute"] = broken
        with self.assertRaises(OSError):
            await self.controller.step()
        self.assertEqual(self.controller.control, Control.STOPPED)

    async def test_hand_back_waits_for_resume(self):
        self.controller.take_over()
        with self.assertRaises(ValueError):
            self.controller.resume()
        self.controller.hand_back()
        self.assertEqual(await self.controller.step(), StepOutcome.NOT_RUNNING)
        self.controller.resume()
        self.assertEqual(await self.controller.step(), StepOutcome.VERIFIED)

    def test_unbuilt_parts_refuse_to_start(self):
        for create in (ArknightsScreen, AgentProposer):
            with self.assertRaises(NotBuiltError):
                create()
