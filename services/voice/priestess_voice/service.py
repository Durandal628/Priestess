"""NOT IMPLEMENTED (phase A): the FastAPI service and its engines."""

from __future__ import annotations

from typing import NoReturn


class NotBuiltError(NotImplementedError):
    def __init__(self, part: str) -> None:
        super().__init__(f"{part} is not implemented yet (build phase A)")


def create_app() -> NoReturn:
    """Will send mic events to the core and synthesize one segment per request."""
    raise NotBuiltError("voice service (FastAPI)")


class FunASRRecognizer:
    def __init__(self) -> None:
        raise NotBuiltError("VAD + FunASR streaming recognizer")


class CosyVoiceTTS:
    """CosyVoice is a candidate, not a decision."""

    def __init__(self) -> None:
        raise NotBuiltError("CosyVoice TTS")
