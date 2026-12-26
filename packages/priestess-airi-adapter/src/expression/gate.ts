import type { Rewrite } from "@priestess/contracts/config.ts";
import { leadIn, segmentText, timedActs, type Item, type Segment } from "./segment.ts";

export type GateReason = "stale_generation" | "blocked_term" | "rewrite_failed";

export type GateDecision =
  | { readonly released: true; readonly segment: Segment; readonly rewritten: boolean }
  | { readonly released: false; readonly reason: GateReason };

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function rebind(segment: Segment, text: string): Segment {
  const characters = [...text];
  const items: Item[] = [...leadIn(segment)];
  let taken = 0;
  for (const { at, name } of timedActs(segment)) {
    const position = Math.min(characters.length, Math.max(taken, Math.round(at * characters.length)));
    if (position > taken) items.push({ type: "text", text: characters.slice(taken, position).join("") });
    items.push({ type: "act", name });
    taken = position;
  }
  if (taken < characters.length) items.push({ type: "text", text: characters.slice(taken).join("") });
  return { generation: segment.generation, index: segment.index, items };
}

export class ReleaseGate {
  readonly #isCurrent: (generation: number) => boolean;
  readonly #blocked: string[];
  readonly #rewrites: readonly Rewrite[];

  constructor(
    isCurrent: (generation: number) => boolean,
    blockedTerms: readonly string[],
    rewrites: readonly Rewrite[] = [],
  ) {
    this.#isCurrent = isCurrent;
    this.#blocked = blockedTerms.map(normalize).filter(Boolean);
    this.#rewrites = rewrites.filter((r) => r.from);
  }

  check(segment: Segment): GateDecision {
    if (!this.#isCurrent(segment.generation)) return { released: false, reason: "stale_generation" };
    const original = segmentText(segment);
    let text = original;
    for (const { from, to } of this.#rewrites) text = text.replaceAll(from, to);
    const rewritten = text !== original;
    if (this.#hasBlockedTerm(text)) {
      return { released: false, reason: rewritten ? "rewrite_failed" : "blocked_term" };
    }
    if (!rewritten) return { released: true, segment, rewritten: false };
    if (!text.trim()) return { released: false, reason: "rewrite_failed" };
    const rebound = rebind(segment, text);
    if (this.#hasBlockedTerm(segmentText(rebound))) return { released: false, reason: "rewrite_failed" };
    return { released: true, segment: rebound, rewritten: true };
  }

  #hasBlockedTerm(text: string): boolean {
    const plain = normalize(text);
    return this.#blocked.some((term) => plain.includes(term));
  }
}
