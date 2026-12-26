import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "@priestess/contracts/async.ts";
import { NotBuiltError } from "@priestess/contracts/errors.ts";

export interface Audio {
  readonly pcm: Uint8Array;
  readonly sampleRate: number;
  readonly durationMs: number;
}

export interface TTSEngine {
  readonly simulated: boolean;

  synthesize(text: string, signal: AbortSignal): Promise<Audio>;
}

export interface Player {
  readonly simulated: boolean;

  play(audio: Audio, signal: AbortSignal): Promise<void>;
}

export class FakeTTS implements TTSEngine {
  readonly simulated = true;
  readonly #msPerChar: number;

  constructor(msPerChar: number) {
    this.#msPerChar = msPerChar;
  }

  async synthesize(text: string): Promise<Audio> {
    return { pcm: new Uint8Array(), sampleRate: 24_000, durationMs: text.length * this.#msPerChar };
  }
}

export class FakePlayer implements Player {
  readonly simulated = true;

  play(audio: Audio, signal: AbortSignal): Promise<void> {
    return sleep(audio.durationMs, signal);
  }
}

export function wavToAudio(wav: Uint8Array): Audio {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const tag = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));
  if (wav.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let sampleRate = 0;
  let bytesPerSecond = 0;
  for (let at = 12; at + 8 <= wav.byteLength;) {
    const size = view.getUint32(at + 4, true);
    if (tag(at) === "fmt ") {
      if (view.getUint16(at + 8, true) !== 1 || view.getUint16(at + 22, true) !== 16) {
        throw new Error("only 16-bit PCM WAV is supported");
      }
      sampleRate = view.getUint32(at + 12, true);
      bytesPerSecond = view.getUint32(at + 16, true);
    } else if (tag(at) === "data") {
      if (!bytesPerSecond) break;
      const pcm = wav.subarray(at + 8, Math.min(wav.byteLength, at + 8 + size));
      return { pcm, sampleRate, durationMs: Math.round((pcm.byteLength / bytesPerSecond) * 1000) };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("the WAV file has no audio data");
}

export function audioToWav(audio: Audio, channels = 1): Uint8Array {
  const wav = new Uint8Array(44 + audio.pcm.byteLength);
  const view = new DataView(wav.buffer);
  const write = (at: number, text: string) => wav.set([...text].map((c) => c.charCodeAt(0)), at);
  write(0, "RIFF");
  view.setUint32(4, 36 + audio.pcm.byteLength, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, audio.pcm.byteLength, true);
  wav.set(audio.pcm, 44);
  return wav;
}

export function createVoiceServiceTTS(serviceUrl = ""): TTSEngine {
  if (!serviceUrl) throw new NotBuiltError("voice service TTS client without speech.serviceUrl", "A");
  const url = `${serviceUrl.replace(/\/+$/, "")}/tts`;
  let count = 0;
  return {
    simulated: false,
    async synthesize(text, signal) {
      const response = await fetch(url, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ segmentId: `tts-${++count}`, text }),
      });
      if (!response.ok) throw new Error(`voice service: ${response.status} ${(await response.text()).slice(0, 200)}`);
      return wavToAudio(new Uint8Array(await response.arrayBuffer()));
    },
  };
}

export interface Heard {
  readonly text: string;
  readonly confidence: number;
}

export interface Recognizer {
  recognize(wav: Uint8Array, signal: AbortSignal): Promise<Heard>;
}

export function createVoiceServiceRecognizer(serviceUrl = ""): Recognizer {
  if (!serviceUrl) throw new NotBuiltError("voice service recognizer without speech.serviceUrl", "A");
  const url = `${serviceUrl.replace(/\/+$/, "")}/asr`;
  return {
    async recognize(wav, signal) {
      const response = await fetch(url, { method: "POST", signal, headers: { "content-type": "audio/wav" }, body: wav });
      if (!response.ok) throw new Error(`voice service: ${response.status} ${(await response.text()).slice(0, 200)}`);
      const heard = (await response.json()) as Partial<Heard>;
      if (typeof heard.text !== "string" || typeof heard.confidence !== "number") {
        throw new Error("voice service: malformed transcript");
      }
      return { text: heard.text, confidence: Math.min(1, Math.max(0, heard.confidence)) };
    },
  };
}

export function createAudioPlayer(platform: string = process.platform): Player {
  if (platform !== "darwin") throw new NotBuiltError(`audio output on ${platform}`, "A");
  return {
    simulated: false,
    async play(audio, signal) {
      signal.throwIfAborted();
      const folder = await mkdtemp(join(tmpdir(), "priestess-audio-"));
      const file = join(folder, "segment.wav");
      try {
        await writeFile(file, audioToWav(audio));
        await new Promise<void>((resolve, reject) => {
          const child = spawn("afplay", [file], { stdio: "ignore", signal });
          child.once("error", (error) => reject(signal.aborted ? signal.reason : error));
          child.once("exit", (code) => (code === 0 ? resolve() : reject(signal.aborted ? signal.reason : new Error(`afplay exited with ${code}`))));
        });
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },
  };
}
