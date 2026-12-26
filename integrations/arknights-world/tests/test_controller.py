import asyncio
import json
import unittest
from pathlib import Path

from priestess_game.adapters import ArknightsScreen, ArknightsStrategy, NotBuiltError
from priestess_game.controller import (
    Action, Control, Done, GameController, Observation, StepOutcome, Task, TaskStatus,
)


class FakeGame:
    def __init__(self):
        self.now = 1000.0
        self.frame = 0
        self.log = []
        self.hooks = {}
        self.verified = True
        self.confidence = 1.0
        self.phase = "map"
        self.plan = None
        self.fixed_action_id = None
        self.yields = False

    async def _at(self, stage):
        self.log.append(stage)
        if hook := self.hooks.get(stage):
            hook()
        if self.yields:
            await asyncio.sleep(0)

    async def observe(self):
        self.frame += 1
        seen = Observation("run-1", f"f{self.frame}", self.now, {}, self.phase, self.confidence)
        await self._at("observe")
        return seen

    async def propose(self, observation, task):
        await self._at("propose")
        if self.plan is not None:
            if not self.plan:
                return Done("finished the plan")
            step = self.plan.pop(0)
            if step is None:
                return None
            return Action(f"a-{step}", observation.frame_id, step)
        action_id = self.fixed_action_id or f"a{self.frame}"
        return Action(action_id, observation.frame_id, "deploy", {"tile": [3, 4]}, "operator on tile")

    async def execute(self, action):
        await self._at("execute")

    def abort(self):
        self.log.append("abort")

    async def verify(self, action, before, after):
        await self._at("verify")
        return self.verified


EXAMPLES = Path(__file__).parents[3] / "packages/priestess-contracts/schemas/examples"


def example(name):
    return json.loads((EXAMPLES / f"{name}.json").read_text(encoding="utf-8"))


class ControllerRules(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.game = g = FakeGame()
        self.events = []
        self.controller = GameController(
            g, g, g, g, max_observation_age_ms=2000, max_consecutive_failures=2, min_confidence=0.6,
            publish=self.events.append, simulated=True, clock=lambda: g.now,
        )

    def receipts(self):
        return [e["payload"]["status"] for e in self.events if e["kind"] == "action_receipt"]

    async def test_one_step_observes_proposes_executes_and_verifies(self):
        self.controller.start()
        self.assertEqual(await self.controller.step(), StepOutcome.VERIFIED)
        self.assertEqual(self.game.log, ["observe", "propose", "execute", "observe", "verify"])
        self.assertEqual(self.receipts(), ["requested", "accepted", "executed", "verified"])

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
        self.assertIn("abort", self.game.log)

    async def test_stale_observation_is_not_acted_on(self):
        self.controller.start()
        self.game.hooks["propose"] = lambda: setattr(self.game, "now", self.game.now + 2001)
        self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
        self.assertNotIn("execute", self.game.log)

    async def test_an_unsure_observation_is_not_acted_on(self):
        self.controller.start()
        self.game.confidence = 0.5
        self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
        self.assertEqual(self.game.log, ["observe"])

    async def test_an_action_runs_once_however_often_it_is_proposed(self):
        self.controller.start()
        self.game.fixed_action_id = "same"
        self.assertEqual(await self.controller.step(), StepOutcome.VERIFIED)
        self.assertEqual(await self.controller.step(), StepOutcome.DISCARDED)
        self.assertEqual(self.game.log.count("execute"), 1)
        self.assertEqual(self.receipts()[-2:], ["requested", "failed"])

    async def test_overlapping_steps_execute_once(self):
        self.controller.start()
        self.game.yields = True
        outcomes = await asyncio.gather(self.controller.step(), self.controller.step())
        self.assertEqual(sorted(outcomes), [StepOutcome.BUSY, StepOutcome.VERIFIED])
        self.assertEqual(self.game.log.count("execute"), 1)

    async def test_may_decide_to_wait(self):
        self.controller.start()
        self.game.plan = [None]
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
        self.assertEqual(self.receipts()[-1], "failed")

    async def test_hand_back_waits_for_resume(self):
        self.controller.take_over()
        with self.assertRaises(ValueError):
            self.controller.resume()
        self.controller.hand_back()
        self.assertEqual(await self.controller.step(), StepOutcome.NOT_RUNNING)
        self.controller.resume()
        self.assertEqual(await self.controller.step(), StepOutcome.VERIFIED)

    async def test_a_task_replans_after_every_action_until_done(self):
        self.game.plan = ["move", None, "fight"]
        state = await self.controller.run_task(Task("t1", "clear the floor"), idle_delay=0)
        self.assertEqual((state.status, state.steps, state.detail), (TaskStatus.SUCCEEDED, 2, "finished the plan"))
        self.assertEqual(self.game.log.count("propose"), 4)
        self.assertEqual(self.controller.control, Control.PAUSED)
        task_ids = {e["payload"]["taskId"] for e in self.events if e["kind"] == "action_receipt"}
        self.assertEqual(task_ids, {"t1"})

    async def test_stopping_cancels_a_task_and_failures_fail_it(self):
        self.game.plan = [f"m{i}" for i in range(50)]
        self.game.hooks["verify"] = self.controller.stop
        state = await self.controller.run_task(Task("t1", "x"), idle_delay=0)
        self.assertEqual(state.status, TaskStatus.CANCELLED)
        self.setUp()
        self.game.plan = [f"m{i}" for i in range(50)]
        self.game.verified = False
        state = await self.controller.run_task(Task("t2", "x"), idle_delay=0)
        self.assertEqual((state.status, state.steps), (TaskStatus.FAILED, 2))

    async def test_scene_changes_and_control_changes_are_reported_once(self):
        self.controller.start()
        await self.controller.step()
        await self.controller.step()
        self.game.phase = "battle"
        await self.controller.step()
        phases = [e["payload"]["phase"] for e in self.events if e["kind"] == "observation"]
        self.assertEqual(phases, ["map", "battle"])
        self.controller.stop()
        controls = [(e["payload"]["from"], e["payload"]["to"]) for e in self.events if e["kind"] == "control"]
        self.assertEqual(controls, [("stopped", "running"), ("running", "stopped")])
        self.assertTrue(all(e["source"] == "game" and e["simulated"] for e in self.events))

    async def test_payloads_have_the_shape_the_core_checks(self):
        self.game.plan = ["move"]
        state = await self.controller.run_task(Task("t1", "x"), idle_delay=0)
        receipt = next(e["payload"] for e in self.events if e["kind"] == "action_receipt")
        observation = next(e["payload"] for e in self.events if e["kind"] == "observation")
        self.assertEqual(set(receipt), set(example("action_receipt")))
        self.assertEqual(set(observation), set(example("game_observation")))
        self.assertEqual(set(state.to_json()), set(example("game_task")))

    def test_unbuilt_parts_refuse_to_start(self):
        for create in (ArknightsScreen, ArknightsStrategy):
            with self.assertRaises(NotBuiltError):
                create()
