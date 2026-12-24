import { NotBuiltError } from "../errors.ts";

/** Will read events, draft Proposals from a snapshot, and give them to the one committer. */
export interface Consolidator {
  /** One background pass. On VersionConflict it starts again from a new snapshot. */
  run(signal: AbortSignal): Promise<void>;
}

/** NOT IMPLEMENTED (phase C). */
export function createConsolidator(): Consolidator {
  throw new NotBuiltError("background memory consolidation", "C");
}
