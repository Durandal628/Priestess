/** What viewers see. Portrait first, Live2D later; both will run in a browser page that OBS can capture. */

import { NotBuiltError } from "./errors.ts";

export interface Stage {
  act(name: string): void;
  /** A sentence began playing. */
  caption(text: string): void;
  /** Return to neutral after an interruption. */
  reset(): void;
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

/** NOT IMPLEMENTED (phase B). Will switch between images that you supply, one per act name. */
export function createPortraitStage(): Stage {
  throw new NotBuiltError("portrait stage", "B");
}

/** NOT IMPLEMENTED (after phase B). */
export function createLive2DStage(): Stage {
  throw new NotBuiltError("Live2D stage", "after B");
}
