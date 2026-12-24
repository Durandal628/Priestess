/** Synthesis and playback interfaces, with silent fakes that take a believable time. */

import { sleep } from "../async.ts";
import { NotBuiltError } from "../errors.ts";

export interface Audio {
  /** Mono, signed 16-bit little-endian. */
  readonly pcm: Uint8Array;
  readonly sampleRate: number;
  readonly durationMs: number;
}

export interface TTSEngine {
  readonly simulated: boolean;
  /** Synthesize one segment. Should stop when `signal` aborts. */
  synthesize(text: string, signal: AbortSignal): Promise<Audio>;
}

export interface Player {
  readonly simulated: boolean;
  /** Resolve when the audio has been heard. Aborting must silence it at once and reject. */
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

/** NOT IMPLEMENTED (phase A). Will call the Python voice service, one request per segment. */
export function createVoiceServiceTTS(): TTSEngine {
  throw new NotBuiltError("voice service TTS client", "A");
}

/** NOT IMPLEMENTED (phase A). */
export function createAudioPlayer(): Player {
  throw new NotBuiltError("audio output player", "A");
}
