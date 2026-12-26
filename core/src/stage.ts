import { NotBuiltError } from "./errors.ts";

export interface Stage {
  act(name: string): void;

  caption(text: string): void;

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

export function createPortraitStage(): Stage {
  throw new NotBuiltError("portrait stage", "B");
}

export function createLive2DStage(): Stage {
  throw new NotBuiltError("Live2D stage", "after B");
}
