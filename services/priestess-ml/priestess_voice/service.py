from __future__ import annotations

import asyncio
import io
import json
import wave
from typing import Any

from .contracts import Audio, SpeechRecognizer, TTSEngine

MAX_BODY_BYTES = 16_000_000
REASONS = {200: "OK", 400: "Bad Request", 404: "Not Found", 500: "Internal Server Error", 501: "Not Implemented"}

Reply = tuple[int, str, bytes]


def to_wav(audio: Audio) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as speech:
        speech.setnchannels(1)
        speech.setsampwidth(2)
        speech.setframerate(audio.sample_rate)
        speech.writeframes(audio.pcm)
    return out.getvalue()


def from_wav(data: bytes) -> Audio:
    try:
        with wave.open(io.BytesIO(data), "rb") as speech:
            if speech.getsampwidth() != 2 or speech.getnchannels() != 1:
                raise ValueError("expected 16-bit mono WAV")
            return Audio(speech.readframes(speech.getnframes()), speech.getframerate())
    except (wave.Error, EOFError) as error:
        raise ValueError(f"not a WAV file: {error}") from error


def as_json(status: int, payload: dict[str, Any]) -> Reply:
    return status, "application/json", json.dumps(payload, ensure_ascii=False).encode("utf-8")


class VoiceService:
    def __init__(self, *, tts: TTSEngine | None = None, recognizer: SpeechRecognizer | None = None) -> None:
        self._tts = tts
        self._recognizer = recognizer
        self._server: asyncio.Server | None = None

    @property
    def port(self) -> int:
        assert self._server is not None
        return self._server.sockets[0].getsockname()[1]

    async def start(self, port: int = 0, host: str = "127.0.0.1") -> None:
        self._server = await asyncio.start_server(self._serve, host, port)

    async def close(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()

    async def handle(self, method: str, path: str, body: bytes) -> Reply:
        if method == "GET" and path == "/health":
            return as_json(200, {
                "ok": True,
                "tts": self._tts.name if self._tts else None,
                "asr": self._recognizer.name if self._recognizer else None,
            })
        if method == "POST" and path == "/tts":
            if self._tts is None:
                return as_json(501, {"error": "no TTS engine is loaded"})
            request = json.loads(body)
            if (
                not isinstance(request, dict) or set(request) != {"segmentId", "text"}
                or not all(isinstance(request[key], str) and request[key] for key in request)
            ):
                return as_json(400, {"error": "expected {segmentId, text}"})
            return 200, "audio/wav", to_wav(await self._tts.synthesize(request["text"]))
        if method == "POST" and path == "/asr":
            if self._recognizer is None:
                return as_json(501, {"error": "no recognizer is loaded"})
            transcript = await self._recognizer.recognize(from_wav(body))
            return as_json(200, {"text": transcript.text, "confidence": transcript.confidence, "final": transcript.final})
        return as_json(404, {"error": "not found"})

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        reply = as_json(400, {"error": "bad request"})
        try:
            method, path, _ = (await reader.readline()).decode("latin-1").split(" ", 2)
            length = 0
            while (line := (await reader.readline()).decode("latin-1").strip()):
                name, _, value = line.partition(":")
                if name.lower() == "content-length":
                    length = int(value)
            if length > MAX_BODY_BYTES:
                raise ValueError("body too large")
            reply = await self.handle(method, path, await reader.readexactly(length) if length else b"")
        except (ValueError, asyncio.IncompleteReadError) as error:
            reply = as_json(400, {"error": str(error) or "bad request"})
        except Exception as error:
            reply = as_json(500, {"error": str(error)})
        status, kind, data = reply
        head = f"HTTP/1.1 {status} {REASONS[status]}\r\ncontent-type: {kind}\r\ncontent-length: {len(data)}\r\nconnection: close\r\n\r\n"
        try:
            writer.write(head.encode("latin-1") + data)
            await writer.drain()
        except ConnectionError:
            pass
        finally:
            writer.close()
