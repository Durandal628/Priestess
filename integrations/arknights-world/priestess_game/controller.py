from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Protocol

from .events import make_event


@dataclass(frozen=True, slots=True)
class Observation:
    run_id: str
    frame_id: str
    time: float
    state: Mapping[str, Any] = field(default_factory=dict)
    phase: str = ""
    confidence: float = 1.0


@dataclass(frozen=True, slots=True)
class Action:
    action_id: str
    frame_id: str
    name: str
    arguments: Mapping[str, Any] = field(default_factory=dict)
    expectation: str = ""


@dataclass(frozen=True, slots=True)
class Done:
    detail: str = ""


@dataclass(frozen=True, slots=True)
class Task:
    task_id: str
    goal: str


class TaskStatus(StrEnum):
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    CANCELLED = "cancelled"


@dataclass(slots=True)
class TaskState:
    task_id: str
    status: TaskStatus = TaskStatus.RUNNING
    steps: int = 0
    detail: str = ""

    def to_json(self) -> dict[str, Any]:
        return {"taskId": self.task_id, "status": self.status.value, "steps": self.steps, "detail": self.detail}


class Observer(Protocol):
    async def observe(self) -> Observation: ...


class Proposer(Protocol):
    async def propose(self, observation: Observation, task: Task | None) -> Action | Done | None: ...


class Executor(Protocol):
    async def execute(self, action: Action) -> None: ...

    def abort(self) -> None: ...


class Verifier(Protocol):
    async def verify(self, action: Action, before: Observation, after: Observation) -> bool: ...


class Control(StrEnum):
    STOPPED = "stopped"
    RUNNING = "running"
    PAUSED = "paused"
    USER = "user"


class StepOutcome(StrEnum):
    NOT_RUNNING = "not_running"
    BUSY = "busy"
    NOTHING_TO_DO = "nothing_to_do"
    DONE = "done"
    DISCARDED = "discarded"
    UNVERIFIED = "unverified"
    VERIFIED = "verified"
    FAILED = "failed"


COMMANDS = ("start", "pause", "resume", "take_over", "hand_back", "stop")
Publish = Callable[[dict[str, Any]], None]


def new_id() -> str:
    return uuid.uuid4().hex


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
        min_confidence: float = 0.0,
        publish: Publish | None = None,
        simulated: bool = False,
        clock: Callable[[], float] = lambda: time.time() * 1000,
    ) -> None:
        self._observer, self._proposer, self._executor, self._verifier = observer, proposer, executor, verifier
        self._max_age = max_observation_age_ms
        self._max_failures = max_consecutive_failures
        self._min_confidence = min_confidence
        self._publish = publish
        self._simulated = simulated
        self._clock = clock
        self._control = Control.STOPPED
        self._epoch = 0
        self._failures = 0
        self._stepping = False
        self._executed: set[str] = set()
        self._phase: tuple[str, str] | None = None
        self._tasks: dict[str, TaskState] = {}
        self._done_detail = ""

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
        self._change(Control.PAUSED, {Control.USER})

    def stop(self) -> None:
        self._change(Control.STOPPED, set(Control))

    def command(self, name: str) -> Control:
        if name not in COMMANDS:
            raise ValueError(f"unknown command {name!r}")
        getattr(self, name)()
        return self._control

    def task(self, task_id: str) -> TaskState | None:
        return self._tasks.get(task_id)

    def _emit(self, kind: str, payload: dict[str, Any], confidence: float = 1.0) -> None:
        if self._publish is None:
            return
        self._publish(
            make_event(
                kind, payload, confidence=confidence, visibility="internal", simulated=self._simulated,
                time_ms=int(self._clock()),
            )
        )

    def _receipt(self, action: Action, status: str, task: Task | None, detail: str = "") -> None:
        self._emit(
            "action_receipt",
            {
                "actionId": action.action_id, "frameId": action.frame_id, "name": action.name, "status": status,
                "taskId": task.task_id if task else None, "detail": detail,
            },
        )

    def _change(self, to: Control, allowed_from: set[Control]) -> None:
        if self._control not in allowed_from:
            raise ValueError(f"cannot go from {self._control} to {to}")
        was_running = self._control is Control.RUNNING
        previous = self._control
        self._control = to
        self._epoch += 1
        if was_running:
            self._executor.abort()
        if previous is not to:
            self._emit("control", {"from": previous.value, "to": to.value})

    def _seen(self, observation: Observation) -> None:
        phase = (observation.run_id, observation.phase)
        if phase == self._phase:
            return
        self._phase = phase
        self._emit(
            "observation",
            {"runId": observation.run_id, "frameId": observation.frame_id, "phase": observation.phase},
            observation.confidence,
        )

    async def step(self, task: Task | None = None) -> StepOutcome:
        if self._control is not Control.RUNNING:
            return StepOutcome.NOT_RUNNING
        if self._stepping:
            return StepOutcome.BUSY
        self._stepping = True
        try:
            return await self._step(task)
        finally:
            self._stepping = False

    async def _step(self, task: Task | None) -> StepOutcome:
        epoch = self._epoch
        action: Action | None = None
        try:
            before = await self._observer.observe()
            if epoch != self._epoch:
                return StepOutcome.DISCARDED
            self._seen(before)
            if before.confidence < self._min_confidence:
                return StepOutcome.DISCARDED
            decision = await self._proposer.propose(before, task)
            if epoch != self._epoch or self._clock() - before.time > self._max_age:
                return StepOutcome.DISCARDED
            if decision is None:
                return StepOutcome.NOTHING_TO_DO
            if isinstance(decision, Done):
                self._done_detail = decision.detail
                return StepOutcome.DONE
            action = decision
            self._receipt(action, "requested", task)
            if action.frame_id != before.frame_id or action.action_id in self._executed:
                reason = "duplicate" if action.action_id in self._executed else "stale_frame"
                self._receipt(action, "failed", task, reason)
                return StepOutcome.DISCARDED
            self._executed.add(action.action_id)
            self._receipt(action, "accepted", task)
            await self._executor.execute(action)
            self._receipt(action, "executed", task)
            if epoch != self._epoch:
                return StepOutcome.UNVERIFIED
            after = await self._observer.observe()
            verified = await self._verifier.verify(action, before, after)
        except Exception as error:
            if action is not None:
                self._receipt(action, "failed", task, f"error: {error}")
            if epoch == self._epoch:
                self.stop()
            raise
        if epoch != self._epoch:
            return StepOutcome.UNVERIFIED
        if verified:
            self._failures = 0
            self._receipt(action, "verified", task)
            return StepOutcome.VERIFIED
        self._failures += 1
        self._receipt(action, "failed", task, "expectation not met")
        if self._failures >= self._max_failures:
            self.stop()
        return StepOutcome.FAILED

    async def run_task(self, task: Task, *, idle_delay: float = 0.2, max_steps: int = 10_000) -> TaskState:
        if any(s.status is TaskStatus.RUNNING for s in self._tasks.values()):
            raise ValueError("another task is running")
        state = self._tasks[task.task_id] = TaskState(task.task_id)
        if self._control is Control.STOPPED:
            self.start()
        try:
            while state.steps < max_steps:
                if self._control is Control.STOPPED:
                    failed = self._failures >= self._max_failures
                    state.status = TaskStatus.FAILED if failed else TaskStatus.CANCELLED
                    state.detail = "too many failed actions" if failed else "stopped"
                    break
                outcome = await self.step(task)
                if outcome is StepOutcome.DONE:
                    state.status, state.detail = TaskStatus.SUCCEEDED, self._done_detail
                    break
                if outcome in (StepOutcome.VERIFIED, StepOutcome.FAILED, StepOutcome.UNVERIFIED):
                    state.steps += 1
                else:
                    await asyncio.sleep(idle_delay)
            else:
                state.status, state.detail = TaskStatus.FAILED, "step limit reached"
        except asyncio.CancelledError:
            state.status, state.detail = TaskStatus.CANCELLED, "cancelled"
            raise
        except Exception as error:
            state.status, state.detail = TaskStatus.FAILED, f"error: {error}"
        finally:
            if self._control is Control.RUNNING:
                self.pause()
        return state
