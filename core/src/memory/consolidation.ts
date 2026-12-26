import { eventText, visibilityRank, type Visibility } from "../events.ts";
import { MemoryRejected, VersionConflict, type MemoryCommitter, type MemoryReader, type StoredEvent } from "./store.ts";

const CURSOR_KEY = "consolidation_cursor";
const BATCH = 500;
const MAX_RETRIES = 3;
const SUMMARY_CHARS = 400;
const INPUT_KINDS = ["transcript_final", "text", "correct", "message", "notice"];
const HEARD_KINDS = ["finished"];

export interface EpisodeLine {
  readonly speaker: "user" | "viewer" | "game" | "priestess";
  readonly text: string;
}

export interface Summarizer {
  summarize(lines: readonly EpisodeLine[], signal: AbortSignal): Promise<string>;
}

const SPEAKERS: Record<EpisodeLine["speaker"], string> = { user: "博士", viewer: "观众", game: "游戏", priestess: "她" };

export class TranscriptSummarizer implements Summarizer {
  async summarize(lines: readonly EpisodeLine[]): Promise<string> {
    const text = lines.map((l) => `${SPEAKERS[l.speaker]}：${l.text}`).join(" ");
    const characters = [...text];
    return characters.length > SUMMARY_CHARS ? `${characters.slice(0, SUMMARY_CHARS).join("")}…` : text;
  }
}

export interface Consolidator {
  run(signal: AbortSignal): Promise<number>;
}

function toLine(event: StoredEvent): EpisodeLine | null {
  if (event.source === "playback" && HEARD_KINDS.includes(event.kind)) {
    const text = eventText(event).trim();
    return text ? { speaker: "priestess", text } : null;
  }
  if (!INPUT_KINDS.includes(event.kind)) return null;
  const text = eventText(event).trim();
  if (!text) return null;
  if (event.source === "live_chat") return { speaker: "viewer", text };
  if (event.source === "game") return { speaker: "game", text };
  if (event.source === "mic" || event.source === "control_panel") return { speaker: "user", text };
  return null;
}

export class EpisodeConsolidator implements Consolidator {
  readonly #committer: MemoryCommitter;
  readonly #reader: MemoryReader;
  readonly #allowSimulated: boolean;
  readonly #episodeGapMs: number;
  readonly #busy: () => boolean;
  readonly #summarizer: Summarizer;
  readonly #clock: () => number;
  readonly #onCommit: () => void;

  constructor(options: {
    committer: MemoryCommitter;
    reader: MemoryReader;
    allowSimulated: boolean;
    episodeGapMs: number;
    busy?: () => boolean;
    summarizer?: Summarizer;
    clock?: () => number;
    onCommit?: () => void;
  }) {
    this.#committer = options.committer;
    this.#reader = options.reader;
    this.#allowSimulated = options.allowSimulated;
    this.#episodeGapMs = options.episodeGapMs;
    this.#busy = options.busy ?? (() => false);
    this.#summarizer = options.summarizer ?? new TranscriptSummarizer();
    this.#clock = options.clock ?? Date.now;
    this.#onCommit = options.onCommit ?? (() => {});
  }

  async run(signal: AbortSignal): Promise<number> {
    let committed = 0;
    for (;;) {
      signal.throwIfAborted();
      if (this.#busy()) return committed;
      const cursor = Number(this.#reader.meta(CURSOR_KEY) ?? 0);
      const events = this.#reader.eventsAfter(cursor, BATCH);
      const group = this.#firstClosedGroup(events);
      if (!group) return committed;
      if (await this.#commit(group, signal)) committed++;
      this.#committer.setMeta(CURSOR_KEY, String(group.at(-1)!.cursor));
    }
  }

  #firstClosedGroup(events: readonly StoredEvent[]): StoredEvent[] | null {
    const group: StoredEvent[] = [];
    let lastTime = 0;
    for (const event of events) {
      const starts = group.length > 0 && toLine(event) !== null &&
        (event.time - lastTime > this.#episodeGapMs || event.sessionId !== group[0]!.sessionId);
      if (starts) return group;
      group.push(event);
      if (toLine(event) !== null) lastTime = event.time;
    }
    if (!group.length) return null;
    const quietFor = this.#clock() - Math.max(lastTime, group.at(-1)!.time);
    return events.length === BATCH || quietFor > this.#episodeGapMs ? group : null;
  }

  async #commit(group: readonly StoredEvent[], signal: AbortSignal): Promise<boolean> {
    const used = group.filter((e) => toLine(e) !== null && (this.#allowSimulated || !e.simulated));
    const inputs = used.filter((e) => e.source !== "playback");
    if (!inputs.length) return false;
    const summary = (await this.#summarizer.summarize(used.map((e) => toLine(e)!), signal)).trim();
    if (!summary) return false;
    const visibility = used.reduce<Visibility>(
      (most, e) => (visibilityRank(e.visibility) > visibilityRank(most) ? e.visibility : most), "public",
    );
    const record = {
      id: `episode-${inputs[0]!.eventId}`,
      visibility,
      evidence: used.map((e) => e.eventId),
      startedAt: used[0]!.time,
      endedAt: used.at(-1)!.time,
      summary,
    };
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      signal.throwIfAborted();
      try {
        this.#committer.commit({
          changes: [{ scope: "episodes", record }],
          expectedVersions: { episodes: this.#reader.versions().episodes },
          reason: "background consolidation",
        });
        this.#onCommit();
        return true;
      } catch (error) {
        if (error instanceof VersionConflict) continue;
        if (error instanceof MemoryRejected && /UNIQUE|constraint/i.test(error.message)) return false;
        throw error;
      }
    }
    return false;
  }
}
