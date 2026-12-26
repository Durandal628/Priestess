from __future__ import annotations

import argparse
import asyncio

from .contracts import SpeechRecognizer, TTSEngine
from .engines import CosyVoiceTTS, FunASRRecognizer, SystemVoiceTTS
from .service import VoiceService


def parse() -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="priestess_voice", description="Speech synthesis and recognition over HTTP.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--tts", choices=["system", "cosyvoice", "none"], default="system")
    parser.add_argument("--voice", default="Tingting", help="system voice name")
    parser.add_argument("--asr", choices=["funasr", "none"], default="funasr")
    parser.add_argument("--asr-model", default="iic/SenseVoiceSmall")
    parser.add_argument("--asr-language", default="zh", help="zh, en, yue, ja, ko or auto")
    parser.add_argument("--asr-hub", choices=["ms", "hf"], default="ms", help="where the model is downloaded from")
    parser.add_argument("--device", default="cpu", help="cpu, mps or cuda:0")
    return parser.parse_args()


async def run(args: argparse.Namespace) -> None:
    tts: TTSEngine | None = None
    if args.tts == "system":
        tts = SystemVoiceTTS(args.voice)
    elif args.tts == "cosyvoice":
        tts = CosyVoiceTTS()
    recognizer: SpeechRecognizer | None = None
    if args.asr == "funasr":
        recognizer = FunASRRecognizer(args.asr_model, args.device, args.asr_language, args.asr_hub)
    service = VoiceService(tts=tts, recognizer=recognizer)
    await service.start(args.port, args.host)
    print(
        f"voice service on http://{args.host}:{service.port} "
        f"(tts: {tts.name if tts else 'none'}, asr: {recognizer.name if recognizer else 'none'})",
        flush=True,
    )
    try:
        await asyncio.Event().wait()
    finally:
        await service.close()


if __name__ == "__main__":
    try:
        asyncio.run(run(parse()))
    except KeyboardInterrupt:
        pass
