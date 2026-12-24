"""Builds events for the core, in the shape of contracts/event.schema.json."""

from __future__ import annotations

import time
import uuid
from typing import Any


def make_event(
    kind: str,
    payload: dict[str, Any],
    *,
    confidence: float,
    visibility: str,
    simulated: bool,
    time_ms: int | None = None,
    event_id: str | None = None,
) -> dict[str, Any]:
    return {
        "eventId": event_id or str(uuid.uuid4()),
        "source": "game",
        "kind": kind,
        "time": int(time.time() * 1000) if time_ms is None else time_ms,
        "confidence": confidence,
        "visibility": visibility,
        "simulated": simulated,
        "payload": payload,
    }
