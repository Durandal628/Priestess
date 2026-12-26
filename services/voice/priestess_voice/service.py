from __future__ import annotations

from typing import NoReturn


class NotBuiltError(NotImplementedError):
    def __init__(self, part: str) -> None:
        super().__init__(f"{part} is not implemented yet (build phase A)")


def create_app() -> NoReturn:
    raise NotBuiltError("voice service (FastAPI)")


class FunASRRecognizer:
    def __init__(self) -> None:
        raise NotBuiltError("VAD + FunASR streaming recognizer")


class CosyVoiceTTS:
    def __init__(self) -> None:
        raise NotBuiltError("CosyVoice TTS")
