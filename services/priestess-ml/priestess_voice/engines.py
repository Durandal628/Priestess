from __future__ import annotations

import asyncio
import re
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any

from .contracts import Audio, Transcript


class NotBuiltError(NotImplementedError):
    def __init__(self, part: str) -> None:
        super().__init__(f"{part} is not implemented yet (build phase A)")


class EngineUnavailable(RuntimeError):
    pass


class SystemVoiceTTS:
    def __init__(self, voice: str = "Tingting", sample_rate: int = 24_000) -> None:
        if sys.platform != "darwin":
            raise EngineUnavailable("the system voice needs macOS")
        self.name = f"system_voice:{voice}"
        self._voice = voice
        self._sample_rate = sample_rate

    async def synthesize(self, text: str) -> Audio:
        with tempfile.TemporaryDirectory(prefix="priestess-tts-") as folder:
            script, out = Path(folder, "text.txt"), Path(folder, "speech.wav")
            script.write_text(text, encoding="utf-8")
            process = await asyncio.create_subprocess_exec(
                "say", "-v", self._voice, "-f", str(script), "-o", str(out),
                "--file-format=WAVE", f"--data-format=LEI16@{self._sample_rate}",
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
            )
            try:
                _, problem = await process.communicate()
            except asyncio.CancelledError:
                process.kill()
                raise
            if process.returncode != 0:
                raise RuntimeError(f"say failed: {problem.decode('utf-8', 'replace').strip()}")
            with wave.open(str(out), "rb") as speech:
                return Audio(speech.readframes(speech.getnframes()), speech.getframerate())


class FunASRRecognizer:
    def __init__(
        self, model: str = "iic/SenseVoiceSmall", device: str = "cpu", language: str = "zh", hub: str = "ms",
        vad_model: str = "fsmn-vad",
    ) -> None:
        try:
            import numpy
            from funasr import AutoModel
        except ImportError as error:
            raise EngineUnavailable("FunASR is not installed; install this package with the asr extra") from error
        self.name = f"funasr:{model}+{vad_model}"
        self._numpy = numpy
        self._language = language
        self._model: Any = AutoModel(
            model=model, vad_model=vad_model, vad_kwargs={"max_single_segment_time": 30_000},
            device=device, hub=hub, disable_update=True, disable_pbar=True,
        )
        self._busy = asyncio.Lock()

    def _run(self, audio: Audio) -> str:
        samples = self._numpy.frombuffer(audio.pcm, dtype="<i2").astype("float32") / 32768.0
        results = self._model.generate(
            input=samples, fs=audio.sample_rate, cache={}, language=self._language, use_itn=True,
            merge_vad=True, merge_length_s=15,
        )
        text = str(results[0].get("text", "")) if results else ""
        return re.sub(r"<\|[^|]*\|>", "", text).strip()

    async def recognize(self, audio: Audio) -> Transcript:
        async with self._busy:
            text = await asyncio.to_thread(self._run, audio)
        return Transcript(text, 1.0 if text else 0.0, True)


class CosyVoiceTTS:
    def __init__(self) -> None:
        raise NotBuiltError("CosyVoice TTS")
