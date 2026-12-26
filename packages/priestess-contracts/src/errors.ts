export class NotBuiltError extends Error {
  readonly part: string;
  readonly phase: string;

  constructor(part: string, phase: string) {
    super(`${part} is not implemented yet (build phase ${phase})`);
    this.name = "NotBuiltError";
    this.part = part;
    this.phase = phase;
  }
}
