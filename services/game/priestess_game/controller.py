"""Observe, propose, execute, verify, stop.

The user always wins: pause, take over and stop act at once, and an action proposed before any of
them is never executed after it.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Protocol


@dataclass(frozen=True, slots=True)
class Observation:
    time: float  # Unix milliseconds
    state: Mapping[str, Any]


@dataclass(frozen=True, slots=True)
class Action:
    name: str
    arguments: Mapping[str, Any] = field(default_factory=dict)
    expectation: str = ""  # what should be true afterwards; verify checks it


class Observer(Protocol):
    async def observe(self) -> Observation: ...


class Proposer(Protocol):
    async def propose(self, observation: Observation) -> Action | None:
        """The next action, or None to wait."""
        ...


class Executor(Protocol):
    async def execute(self, action: Action) -> None: ...

    def abort(self) -> None:
        """Release all input now. Called when the user pauses, takes over or stops."""
        ...


class Verifier(Protocol):
    async def verify(self, action: Action, before: Observation, after: Observation) -> bool: ...


class Control(StrEnum):
    STOPPED = "stopped"
    RUNNING = "running"
    PAUSED = "paused"
    USER = "user"  # the user has taken over


class StepOutcome(StrEnum):
    NOT_RUNNING = "not_running"
    NOTHING_TO_DO = "nothing_to_do"
    DISCARDED = "discarded"  # control changed or the observation went stale; nothing was executed
    UNVERIFIED = "unverified"  # executed, then control changed before it could be checked
    VERIFIED = "verified"
    FAILED = "failed"


class GameController:
    def __init__(
        self,
        observer: Observer,
        proposer: Proposer,
        executor: Executor,
        verifier: Verifier,
        *,
        max_observation_age_ms: float,
        max_consecutive_failures: int,
        clock: Callable[[], float] = lambda: time.time() * 1000,
    ) -> None:
        self._observer, self._proposer, self._executor, self._verifier = observer, proposer, executor, verifier
        self._max_age = max_observation_age_ms
        self._max_failures = max_consecutive_failures
        self._clock = clock
        self._control = Control.STOPPED
        self._epoch = 0  # changes with every control change
        self._failures = 0

    @property
    def control(self) -> Control:
        return self._control

    def start(self) -> None:
        self._change(Control.RUNNING, {Control.STOPPED})
        self._failures = 0

    def pause(self) -> None:
        self._change(Control.PAUSED, {Control.RUNNING})

    def resume(self) -> None:
        self._change(Control.RUNNING, {Control.PAUSED})

    def take_over(self) -> None:
        self._change(Control.USER, {Control.STOPPED, Control.RUNNING, Control.PAUSED})

    def hand_back(self) -> None:
        """Gives control back paused, so she moves only after an explicit resume."""
        self._change(Control.PAUSED, {Control.USER})

    def stop(self) -> None:
        self._change(Control.STOPPED, set(Control))

    def _change(self, to: Control, allowed_from: set[Control]) -> None:
        if self._control not in allowed_from:
            raise ValueError(f"cannot go from {self._control} to {to}")
        was_running = self._control is Control.RUNNING
        self._control = to
        self._epoch += 1
        if was_running:
            self._executor.abort()

    async def step(self) -> StepOutcome:
        if self._control is not Control.RUNNING:
            return StepOutcome.NOT_RUNNING
        epoch = self._epoch
        try:
            before = await self._observer.observe()
            if epoch != self._epoch:
                return StepOutcome.DISCARDED
            action = await self._proposer.propose(before)
            if epoch != self._epoch or self._clock() - before.time > self._max_age:
                return StepOutcome.DISCARDED
            if action is None:
                return StepOutcome.NOTHING_TO_DO
            await self._executor.execute(action)
            if epoch != self._epoch:
                return StepOutcome.UNVERIFIED
            after = await self._observer.observe()
            verified = await self._verifier.verify(action, before, after)
        except Exception:
            if epoch == self._epoch:
                self.stop()  # an unknown state is no state to keep clicking in
            raise
        if epoch != self._epoch:
            return StepOutcome.UNVERIFIED
        if verified:
            self._failures = 0
            return StepOutcome.VERIFIED
        self._failures += 1
        if self._failures >= self._max_failures:
            self.stop()
        return StepOutcome.FAILED
