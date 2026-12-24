/** The release gate. It passes or blocks a whole segment, so a cue never plays without its sentence. */

import { segmentText, type Segment } from "./segment.ts";

export type GateDecision =
  | { readonly released: true; readonly segment: Segment }
  | { readonly released: false; readonly reason: "stale_generation" | "blocked_term" };

/** Full-width letters, case, spaces and punctuation must not hide a term. */
function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export class ReleaseGate {
  readonly #isCurrent: (generation: number) => boolean;
  readonly #blocked: string[];

  constructor(isCurrent: (generation: number) => boolean, blockedTerms: readonly string[]) {
    this.#isCurrent = isCurrent;
    this.#blocked = blockedTerms.map(normalize).filter(Boolean);
  }

  check(segment: Segment): GateDecision {
    if (!this.#isCurrent(segment.generation)) return { released: false, reason: "stale_generation" };
    const text = normalize(segmentText(segment)); // without cues, so a cue cannot split a term either
    if (this.#blocked.some((term) => text.includes(term))) return { released: false, reason: "blocked_term" };
    return { released: true, segment };
  }
}
