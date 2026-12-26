import { createPlaybackManager, createSpeechPipeline, normalizeActPayload } from "@proj-airi/pipelines-audio";
import type { IntentHandle, PlaybackItem, TextSegment, TextToken } from "@proj-airi/pipelines-audio";
import { abortable, sleep } from "@priestess/contracts/async.ts";
import type { ExpressionConfig, SpeechConfig } from "@priestess/contracts/config.ts";
import type { Audio, Player, TTSEngine } from "./audio.ts";
import { ReleaseGate, type GateReason } from "./expression/gate.ts";
import { SegmentParser } from "./expression/parser.ts";
import { leadIn, segmentId, segmentText, timedActs, type Segment } from "./expression/segment.ts";
import type { Stage } from "./stage.ts";

export interface Receipt {
  readonly kind: "started" | "finished" | "interrupted" | "rejected";
  readonly segment: Segment;
  readonly time: number;
  readonly reason?: string;
  readonly playedFraction: number;
  readonly audioStartedAt: number | null;
}

export interface GatedSpeechOptions {
  readonly expression: ExpressionConfig;
  readonly limits: SpeechConfig;
  readonly acts: readonly string[];
  readonly isCurrent: (generation: number) => boolean;
  readonly tts: TTSEngine;
  readonly player: Player;
  readonly stage: Stage;
  readonly emit: (receipt: Receipt) => void;
  readonly onReleased: (segment: Segment, rewritten: boolean) => void;
  readonly onBlocked: (segment: Segment, reason: GateReason) => void;
  readonly onProblem?: (generation: number, problem: string) => void;
  readonly clock?: () => number;
}

interface Entry {
  readonly segment: Segment;
  readonly intentId: string;
  settled: boolean;
  audioStartedAt: number | null;
  audioClockAt: number | null;
  durationMs: number;
}

interface Turn {
  readonly handle: IntentHandle;
  readonly expiresAt: number;
  readonly drained: Promise<void>;
  readonly settle: () => void;
  started: boolean;
  endedAt: number | null;
  abandoned: string | null;
}

type RejectListener = (event: { item: PlaybackItem<Audio>; reason: string }) => void;

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };
const NO_SOUND: Audio = { pcm: new Uint8Array(), sampleRate: 24_000, durationMs: 0 };
const AIRI_DELAY = /^<\|\s*DELAY\s+([\d.]+)\s*\|>$/i;
const AIRI_ACT = /^<\|\s*ACT\s+(\{.*\})\s*\|>$/is;

function toCue(special: string): string {
  const delay = AIRI_DELAY.exec(special);
  if (delay) return `[DELAY:${delay[1]}]`;
  const act = AIRI_ACT.exec(special);
  if (!act) return "";
  try {
    const name = normalizeActPayload(JSON.parse(act[1]!) as Record<string, unknown>).emotion?.name;
    return name ? `[ACT:${name}]` : "";
  } catch {
    return "";
  }
}

async function within<T>(
  run: (signal: AbortSignal) => Promise<T>, ms: number, outer: AbortSignal, reason: string,
): Promise<T> {
  const limit = new AbortController();
  const signal = AbortSignal.any([outer, limit.signal]);
  const timer = Number.isFinite(ms) ? setTimeout(() => limit.abort(reason), ms) : undefined;
  try {
    return await abortable(run(signal), signal);
  } finally {
    clearTimeout(timer);
  }
}

function why(error: unknown): string {
  return typeof error === "string" ? error : `error: ${error instanceof Error ? error.message : error}`;
}

export function createGatedSpeech(options: GatedSpeechOptions) {
  const clock = options.clock ?? Date.now;
  const { synthesisTimeoutMs, playbackGraceMs, maxGapMs, prefetch } = options.limits;
  const gate = new ReleaseGate(options.isCurrent, options.expression.blockedTerms, options.expression.rewrites);
  const entries = new Map<string, Entry>();
  const turns = new Map<number, Turn>();
  const rejectListeners = new Set<RejectListener>();
  const live = new Set<string>();
  const running = new Set<string>();
  let closed = false;

  const receipt = (id: string, kind: Receipt["kind"], reason?: string): void => {
    const entry = entries.get(id);
    if (!entry || entry.settled) return;
    if (kind !== "started") entry.settled = true;
    let playedFraction = kind === "finished" ? 1 : 0;
    if (kind === "interrupted" && entry.audioStartedAt !== null && entry.durationMs > 0) {
      playedFraction = Math.min(1, (performance.now() - entry.audioStartedAt) / entry.durationMs);
    }
    options.emit({
      kind, segment: entry.segment, time: clock(), playedFraction,
      audioStartedAt: kind === "finished" || kind === "interrupted" ? entry.audioClockAt : null,
      ...(reason === undefined ? {} : { reason }),
    });
  };

  const refusal = (id: string, starting: boolean): string | null => {
    const entry = entries.get(id);
    if (!entry) return "unknown_segment";
    if (closed) return "closed";
    const turn = turns.get(entry.segment.generation);
    if (!turn || !options.isCurrent(entry.segment.generation)) return "stale_generation";
    if (turn.abandoned) return turn.abandoned;
    if (!turn.started && clock() > turn.expiresAt) turn.abandoned = "expired";
    if (starting && turn.endedAt !== null && performance.now() - turn.endedAt > maxGapMs) {
      turn.abandoned = "gap_exceeded";
    }
    return turn.abandoned;
  };

  const player = createPlaybackManager<Audio>({
    maxVoices: 1,
    overflowPolicy: "queue",
    play: async (item, signal) => {
      const entry = entries.get(item.segmentId);
      if (!entry) return;
      const turn = turns.get(entry.segment.generation);
      if (turn) turn.started = true;
      receipt(item.segmentId, "started");
      for (const cue of leadIn(entry.segment)) {
        if (cue.type === "delay") await sleep(cue.ms, signal);
        else options.stage.act(cue.name);
      }
      const text = segmentText(entry.segment);
      if (!text) return;
      options.stage.caption(text);
      const { durationMs } = item.audio;
      const startedAt = performance.now();
      entry.durationMs = durationMs;
      entry.audioStartedAt = startedAt;
      entry.audioClockAt = clock();
      const stop = new AbortController();
      const playing = AbortSignal.any([signal, stop.signal]);
      const acts = async () => {
        for (const { at, name } of timedActs(entry.segment)) {
          await sleep(Math.max(0, startedAt + at * durationMs - performance.now()), playing);
          options.stage.act(name);
        }
      };
      try {
        await Promise.all([
          within((s) => options.player.play(item.audio, s), durationMs + playbackGraceMs, playing, "playback_timeout"),
          acts(),
        ]);
      } catch (error) {
        if (signal.aborted) throw error;
        stop.abort(error);
        throw new Error(why(error));
      }
    },
  });
  player.onEnd(({ item }) => {
    const entry = entries.get(item.segmentId);
    const turn = entry && turns.get(entry.segment.generation);
    if (turn) turn.endedAt = performance.now();
    receipt(item.segmentId, "finished");
  });
  player.onInterrupt(({ item, reason }) => {
    try {
      options.stage.reset();
    } finally {
      receipt(item.segmentId, "interrupted", reason);
    }
  });
  player.onReject(({ item, reason }) => receipt(item.segmentId, "rejected", reason));

  const release = (
    tokens: ReadableStream<TextToken>, meta: { streamId: string; intentId: string; turnId?: string },
  ): ReadableStream<TextSegment> => {
    const generation = Number(meta.turnId);
    const parser = new SegmentParser(generation, { ...options.expression, acts: new Set(options.acts) });
    const reader = tokens.getReader();
    const admit = (segment: Segment): TextSegment | null => {
      const decision = gate.check(segment);
      if (!decision.released) {
        options.onBlocked(segment, decision.reason);
        return null;
      }
      const id = segmentId(decision.segment);
      entries.set(id, {
        segment: decision.segment, intentId: meta.intentId, settled: false,
        audioStartedAt: null, audioClockAt: null, durationMs: 0,
      });
      options.onReleased(decision.segment, decision.rewritten);
      return {
        streamId: meta.streamId, intentId: meta.intentId, segmentId: id, text: segmentText(decision.segment),
        special: null, reason: "hard", createdAt: clock(), ...(meta.turnId === undefined ? {} : { turnId: meta.turnId }),
      };
    };
    const finish = () => {
      for (const problem of parser.problems) options.onProblem?.(generation, problem);
      turns.get(generation)?.settle();
    };
    return new ReadableStream<TextSegment>({
      async pull(controller) {
        for (;;) {
          const { value, done } = await reader.read();
          let text = "";
          if (!done && value.type === "literal") text = value.value ?? "";
          if (!done && value.type === "special") text = toCue(value.value ?? "");
          const admitted = (done ? parser.finish() : parser.feed(text)).map(admit).filter((s) => s !== null);
          for (const segment of admitted) controller.enqueue(segment);
          if (done) {
            finish();
            return controller.close();
          }
          if (admitted.length) return;
        }
      },
      cancel: (reason) => {
        finish();
        return reader.cancel(reason);
      },
    });
  };

  const pipeline = createSpeechPipeline<Audio>({
    logger: SILENT,
    ttsMaxConcurrent: prefetch,
    segmenter: release,
    tts: async (request, signal) => {
      const entry = entries.get(request.segmentId);
      const reason = refusal(request.segmentId, false);
      if (!entry || reason) {
        receipt(request.segmentId, "rejected", reason ?? "unknown_segment");
        return null;
      }
      const text = segmentText(entry.segment);
      if (!text) return NO_SOUND;
      try {
        return await within((s) => options.tts.synthesize(text, s), synthesisTimeoutMs, signal, "synthesis_timeout");
      } catch (error) {
        const turn = turns.get(entry.segment.generation);
        if (!signal.aborted && error === "synthesis_timeout" && turn) turn.abandoned = "synthesis_timeout";
        receipt(request.segmentId, "rejected", signal.aborted ? String(signal.reason) : why(error));
        return null;
      }
    },
    playback: {
      schedule: (item) => {
        const reason = refusal(item.segmentId, true);
        if (!reason) return player.schedule(item);
        receipt(item.segmentId, "rejected", reason);
        for (const listener of rejectListeners) listener({ item, reason });
      },
      stopAll: (reason) => player.stopAll(reason),
      stopByIntent: (intentId, reason) => player.stopByIntent(intentId, reason),
      stopByOwner: (ownerId, reason) => player.stopByOwner(ownerId, reason),
      onStart: (listener) => void player.onStart(listener),
      onEnd: (listener) => void player.onEnd(listener),
      onInterrupt: (listener) => void player.onInterrupt(listener),
      onReject: (listener) => {
        rejectListeners.add(listener);
        player.onReject(listener);
      },
    },
  });

  const sweep = (intentId: string, reason: string): void => {
    for (const [id, entry] of entries) {
      if (entry.intentId !== intentId) continue;
      receipt(id, "rejected", reason);
      entries.delete(id);
    }
    for (const [generation, turn] of turns) {
      if (turn.handle.intentId !== intentId) continue;
      turn.settle();
      turns.delete(generation);
    }
    live.delete(intentId);
    running.delete(intentId);
  };
  pipeline.on("onIntentStart", (intentId) => void running.add(intentId));
  pipeline.on("onIntentEnd", (intentId) => sweep(intentId, "not_played"));
  pipeline.on("onIntentCancel", ({ intentId, reason }) => sweep(intentId, reason ?? "cancelled"));

  return {
    get idle(): boolean {
      return live.size === 0;
    },
    open(generation: number, expiresAt: number): IntentHandle {
      const handle = pipeline.openIntent({
        turnId: String(generation), intentId: `turn-${generation}`, behavior: "queue", priority: "normal",
      });
      const { promise: drained, resolve: settle } = Promise.withResolvers<void>();
      turns.set(generation, { handle, expiresAt, drained, settle, started: false, endedAt: null, abandoned: null });
      live.add(handle.intentId);
      return handle;
    },
    drained(generation: number): Promise<void> {
      return turns.get(generation)?.drained ?? Promise.resolve();
    },
    cancel(generation: number, reason: string): void {
      const turn = turns.get(generation);
      if (!turn) return;
      const { intentId } = turn.handle;
      pipeline.cancelIntent(intentId, reason);
      if (!running.has(intentId)) sweep(intentId, reason);
    },
    close(): void {
      closed = true;
      pipeline.stopAll("closed");
      for (const intentId of [...live]) {
        if (!running.has(intentId)) sweep(intentId, "closed");
      }
      for (const turn of turns.values()) turn.settle();
    },
  };
}

export type GatedSpeech = ReturnType<typeof createGatedSpeech>;
