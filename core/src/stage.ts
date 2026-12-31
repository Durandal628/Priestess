import { NotBuiltError } from "./errors.ts";

export interface Stage {
  act(name: string): void;

  /**
   * Called as the audio starts; `durationMs` is how long she will be speaking. `loudness` is how loud she is, 0..1,
   * every LOUDNESS_STEP_MS; it is absent when there is no real audio.
   */
  caption(text: string, durationMs: number, loudness?: readonly number[]): void;

  reset(): void;

  close?(): void;
}

export class ConsoleStage implements Stage {
  readonly #write: (line: string) => void;

  constructor(write: (line: string) => void = console.log) {
    this.#write = write;
  }

  act(name: string): void {
    this.#write(`    (${name})`);
  }

  caption(text: string): void {
    this.#write(`Priestess: ${text}`);
  }

  reset(): void {
    this.#write("    (interrupted; back to neutral)");
  }
}

export function createPortraitStage(): Stage {
  throw new NotBuiltError("portrait stage", "B");
}
