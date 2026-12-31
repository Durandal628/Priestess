import { abortable, sleep, Slots } from "../async.ts";
import { leadIn, segmentText, timedActs, type Segment } from "../expression/segment.ts";
import type { Stage } from "../stage.ts";
import { loudness, type Audio, type Player, type TTSEngine } from "./audio.ts";

export interface Receipt {
  readonly kind: "started" | "finished" | "interrupted" | "rejected";
  readonly segment: Segment;
  readonly time: number;
  readonly reason?: string;
  readonly playedFraction: number;
  readonly audioStartedAt: number | null;
}

export interface SpeechLimits {
  readonly synthesisTimeoutMs: number;
  readonly playbackGraceMs: number;
  readonly maxGapMs: number;
}

interface Job {
  readonly segment: Segment;
  readonly controller: AbortController;
  readonly synthesis: Promise<Audio> | null;
  started: boolean;
  audioStartedAt: number | null;
  audioClockAt: number | null;
  durationMs: number;
}

const NO_LIMITS: SpeechLimits = { synthesisTimeoutMs: Infinity, playbackGraceMs: Infinity, maxGapMs: Infinity };

function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal, reason: string): Promise<T> {
  if (!Number.isFinite(ms)) return abortable(promise, signal);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(reason), ms);
  return abortable(promise, AbortSignal.any([signal, limit.signal])).finally(() => clearTimeout(timer));
}

export class SpeechQueue {
  readonly #tts: TTSEngine;
  readonly #player: Player;
  readonly #stage: Stage;
  readonly #emit: (receipt: Receipt) => void;
  readonly #clock: () => number;
  readonly #slots: Slots;
  readonly #limits: SpeechLimits;
  #jobs: Job[] = [];
  #current: Job | null = null;
  #working: Promise<void> = Promise.resolve();
  #cancelledThrough = 0;
  #abandoned = new Map<number, string>();
  #last = { generation: 0, index: -1 };
  #ended = { generation: 0, at: 0 };
  #closed = false;

  constructor(options: {
    tts: TTSEngine;
    player: Player;
    stage: Stage;
    emit: (receipt: Receipt) => void;
    prefetch: number;
    clock?: () => number;
    limits?: Partial<SpeechLimits>;
  }) {
    this.#tts = options.tts;
    this.#player = options.player;
    this.#stage = options.stage;
    this.#emit = options.emit;
    this.#clock = options.clock ?? Date.now;
    this.#slots = new Slots(options.prefetch);
    this.#limits = { ...NO_LIMITS, ...options.limits };
  }

  get idle(): boolean {
    return this.#current === null && this.#jobs.length === 0;
  }

  submit(segment: Segment): boolean {
    const refusal = this.#refusal(segment);
    if (refusal) {
      this.#receipt("rejected", segment, 0, null, refusal);
      return false;
    }
    this.#last = { generation: segment.generation, index: segment.index };
    const controller = new AbortController();
    const text = segmentText(segment);
    const limit = this.#limits.synthesisTimeoutMs;
    const synthesis = text
      ? this.#slots.run(
        () => within(this.#tts.synthesize(text, controller.signal), limit, controller.signal, "synthesis_timeout"),
        controller.signal,
      )
      : null;
    synthesis?.catch(() => {});
    this.#jobs.push({
      segment, controller, synthesis, started: false, audioStartedAt: null, audioClockAt: null, durationMs: 0,
    });
    if (this.#current === null) this.#next();
    return true;
  }

  cancelThrough(generation: number, reason: string): void {
    this.#cancelledThrough = Math.max(this.#cancelledThrough, generation);
    this.#drop((job) => job.segment.generation <= this.#cancelledThrough, reason);
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.cancelThrough(this.#last.generation, "closed");
    await this.settled();
  }

  async settled(): Promise<void> {
    while (this.#current) await this.#working;
  }

  #drop(matches: (job: Job) => boolean, reason: string): void {
    const dropped = this.#jobs.filter(matches);
    this.#jobs = this.#jobs.filter((job) => !matches(job));
    if (this.#current && matches(this.#current)) this.#current.controller.abort(reason);
    for (const job of dropped) {
      job.controller.abort(reason);
      this.#receipt("rejected", job.segment, 0, null, reason);
    }
  }

  #abandon(generation: number, reason: string): void {
    this.#abandoned.set(generation, reason);
    for (const known of this.#abandoned.keys()) {
      if (known <= this.#cancelledThrough) this.#abandoned.delete(known);
    }
    this.#drop((job) => job.segment.generation === generation && job !== this.#current, reason);
  }

  #refusal(segment: Segment): string | null {
    if (this.#closed) return "closed";
    if (segment.generation <= this.#cancelledThrough) return "stale_generation";
    const abandoned = this.#abandoned.get(segment.generation);
    if (abandoned) return abandoned;
    const { generation, index } = this.#last;
    const inOrder = segment.generation > generation || (segment.generation === generation && segment.index > index);
    return inOrder ? null : "out_of_order";
  }

  #next(): void {
    this.#current = this.#jobs.shift() ?? null;
    if (this.#current) this.#working = this.#work(this.#current).then(() => this.#next());
  }

  async #work(job: Job): Promise<void> {
    try {
      await this.#perform(job);
      this.#ended = { generation: job.segment.generation, at: performance.now() };
      this.#receipt("finished", job.segment, 1, job.audioClockAt);
    } catch (error) {
      const { signal } = job.controller;
      const reason = signal.aborted ? String(signal.reason) : `error: ${error instanceof Error ? error.message : error}`;
      if (!job.started) return this.#receipt("rejected", job.segment, 0, null, reason);
      let played = 0;
      if (job.audioStartedAt !== null && job.durationMs > 0) {
        played = Math.min(1, (performance.now() - job.audioStartedAt) / job.durationMs);
      }
      job.controller.abort(reason);
      try {
        this.#stage.reset();
      } finally {
        this.#receipt("interrupted", job.segment, played, job.audioClockAt, reason);
      }
    }
  }

  async #perform(job: Job): Promise<void> {
    const { segment, controller: { signal } } = job;
    const { playbackGraceMs, maxGapMs } = this.#limits;
    let audio: Audio | null = null;
    if (job.synthesis) {
      try {
        audio = await abortable(job.synthesis, signal);
      } catch (error) {
        if (!signal.aborted && error === "synthesis_timeout") {
          this.#abandon(segment.generation, "synthesis_timeout");
          job.controller.abort("synthesis_timeout");
        }
        throw error;
      }
    }
    signal.throwIfAborted();
    if (this.#ended.generation === segment.generation && performance.now() - this.#ended.at > maxGapMs) {
      this.#abandon(segment.generation, "gap_exceeded");
      job.controller.abort("gap_exceeded");
      signal.throwIfAborted();
    }
    job.started = true;
    this.#receipt("started", segment, 0, null);
    for (const cue of leadIn(segment)) {
      if (cue.type === "delay") await sleep(cue.ms, signal);
      else this.#stage.act(cue.name);
    }
    if (!audio) return;
    this.#stage.caption(segmentText(segment), audio.durationMs, loudness(audio));
    job.durationMs = audio.durationMs;
    job.audioStartedAt = performance.now();
    job.audioClockAt = this.#clock();
    try {
      await Promise.all([
        within(this.#player.play(audio, signal), audio.durationMs + playbackGraceMs, signal, "playback_timeout"),
        this.#performTimedActs(segment, job.audioStartedAt, audio.durationMs, signal),
      ]);
    } catch (error) {
      if (!signal.aborted && error === "playback_timeout") job.controller.abort("playback_timeout");
      throw error;
    }
  }

  async #performTimedActs(segment: Segment, startedAt: number, durationMs: number, signal: AbortSignal): Promise<void> {
    for (const { at, name } of timedActs(segment)) {
      await sleep(Math.max(0, startedAt + at * durationMs - performance.now()), signal);
      this.#stage.act(name);
    }
  }

  #receipt(
    kind: Receipt["kind"], segment: Segment, playedFraction: number, audioStartedAt: number | null, reason?: string,
  ): void {
    this.#emit({
      kind, segment, time: this.#clock(), playedFraction, audioStartedAt, ...(reason === undefined ? {} : { reason }),
    });
  }
}
