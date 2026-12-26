import { sleep } from "../async.ts";
import { NotBuiltError } from "../errors.ts";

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

export function createVoiceServiceTTS(): TTSEngine {
  throw new NotBuiltError("voice service TTS client", "A");
}

export function createAudioPlayer(): Player {
  throw new NotBuiltError("audio output player", "A");
}
