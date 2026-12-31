import { sleep } from "../async.ts";
import { NotBuiltError } from "../errors.ts";

export interface Audio {
  /** 16-bit little-endian mono. */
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

  close?(): void;
}

export const LOUDNESS_STEP_MS = 20;
const SILENCE = 0.08;

/** How loud each step is next to the loudest part of the sentence, 0..1, so a quiet voice still opens the mouth. */
export function loudness({ pcm, sampleRate }: Audio): readonly number[] | undefined {
  if (pcm.length < 2) return undefined;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = Math.floor(pcm.length / 2);
  const step = Math.round(sampleRate * LOUDNESS_STEP_MS / 1000);
  const levels: number[] = [];
  for (let from = 0; from < samples; from += step) {
    const to = Math.min(samples, from + step);
    let sum = 0;
    for (let i = from; i < to; i++) sum += view.getInt16(i * 2, true) ** 2;
    levels.push(Math.sqrt(sum / (to - from)));
  }
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.95)]!;
  return levels.map((level) => {
    const relative = loud > 0 ? Math.min(1, level / loud) : 0;
    return relative < SILENCE ? 0 : relative;
  });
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
