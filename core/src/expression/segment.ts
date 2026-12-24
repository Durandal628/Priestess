/** A segment is one sentence and its cues. It moves through the gate and the speech queue whole. */

export type Cue = { readonly type: "act"; readonly name: string } | { readonly type: "delay"; readonly ms: number };
export type Item = Cue | { readonly type: "text"; readonly text: string };

export interface Segment {
  readonly generation: number;
  readonly index: number;
  readonly items: readonly Item[];
}

export function segmentId(segment: Segment): string {
  return `${segment.generation}-${segment.index}`;
}

export function segmentText(segment: Segment): string {
  return segment.items.map((i) => (i.type === "text" ? i.text : "")).join("");
}

/** Cues before the first word, in order. */
export function leadIn(segment: Segment): Cue[] {
  const lead: Cue[] = [];
  for (const item of segment.items) {
    if (item.type === "text") break;
    lead.push(item);
  }
  return lead;
}

/** Acts inside the sentence, each with its position as a fraction of the text (0 to 1). */
export function timedActs(segment: Segment): { at: number; name: string }[] {
  const total = segmentText(segment).length;
  let seen = 0;
  const timed: { at: number; name: string }[] = [];
  for (const item of segment.items) {
    if (item.type === "text") seen += item.text.length;
    else if (item.type === "act" && seen > 0) timed.push({ at: seen / total, name: item.name });
  }
  return timed;
}
