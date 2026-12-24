"""The engine interfaces the service will be built around."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True, slots=True)
class Audio:
    pcm: bytes  # mono, signed 16-bit little-endian
    sample_rate: int


@dataclass(frozen=True, slots=True)
class Transcript:
    text: str
    confidence: float
    final: bool


class TTSEngine(Protocol):
    async def synthesize(self, text: str) -> Audio:
        """Synthesize one segment. Must stop promptly when cancelled."""
        ...


class VoiceActivityDetector(Protocol):
    def is_speech(self, frame: bytes) -> bool: ...


class SpeechRecognizer(Protocol):
    def transcribe(self, frames: AsyncIterator[bytes]) -> AsyncIterator[Transcript]:
        """Yield partial transcripts, then one final transcript."""
        ...
