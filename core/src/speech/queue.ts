/**
 * The speech queue: ordered and interruptible.
 *
 * Every submitted segment gets exactly one final receipt. `rejected` means nobody heard any of it.
 * `started` is always followed by `finished` or `interrupted`. Only receipts say what was heard;
 * generated text does not.
 */

import { abortable, sleep, Slots } from "../async.ts";
import { leadIn, segmentText, timedActs, type Segment } from "../expression/segment.ts";
import type { Stage } from "../stage.ts";
import type { Audio, Player, TTSEngine } from "./audio.ts";

export interface Receipt {
  readonly kind: "started" | "finished" | "interrupted" | "rejected";
  readonly segment: Segment;
  readonly time: number;
  readonly reason?: string;
  /** How much of the audio was heard, 0 to 1. */
  readonly playedFraction: number;
}

interface Job {
  readonly segment: Segment;
  readonly controller: AbortController;
  readonly synthesis: Promise<Audio> | null;
  started: boolean;
  audioStartedAt: number | null;
  durationMs: number;
}

export class SpeechQueue {
  readonly #tts: TTSEngine;
  readonly #player: Player;
  readonly #stage: Stage;
  readonly #emit: (receipt: Receipt) => void;
  readonly #clock: () => number;
  readonly #slots: Slots;
  #jobs: Job[] = [];
  #current: Job | null = null;
  #working: Promise<void> = Promise.resolve();
  #cancelledThrough = 0;
  #last = { generation: 0, index: -1 };
  #closed = false;

  constructor(options: {
    tts: TTSEngine;
    player: Player;
    stage: Stage;
    /** Must not throw. */
    emit: (receipt: Receipt) => void;
    prefetch: number;
    clock?: () => number;
  }) {
    this.#tts = options.tts;
    this.#player = options.player;
    this.#stage = options.stage;
    this.#emit = options.emit;
    this.#clock = options.clock ?? Date.now;
    this.#slots = new Slots(options.prefetch);
  }

  get idle(): boolean {
    return this.#current === null && this.#jobs.length === 0;
  }

  submit(segment: Segment): boolean {
    const refusal = this.#refusal(segment);
    if (refusal) {
      this.#receipt("rejected", segment, 0, refusal);
      return false;
    }
    this.#last = { generation: segment.generation, index: segment.index };
    const controller = new AbortController();
    const text = segmentText(segment);
    const synthesis = text
      ? this.#slots.run(() => this.#tts.synthesize(text, controller.signal), controller.signal)
      : null;
    synthesis?.catch(() => {}); // reported when its turn comes
    this.#jobs.push({ segment, controller, synthesis, started: false, audioStartedAt: null, durationMs: 0 });
    if (this.#current === null) this.#next();
    return true;
  }

  /** Silence this generation and all earlier ones, now and for any late segments. */
  cancelThrough(generation: number, reason: string): void {
    this.#cancelledThrough = Math.max(this.#cancelledThrough, generation);
    const cancelled = (job: Job) => job.segment.generation <= this.#cancelledThrough;
    const dropped = this.#jobs.filter(cancelled);
    this.#jobs = this.#jobs.filter((job) => !cancelled(job));
    if (this.#current && cancelled(this.#current)) this.#current.controller.abort(reason);
    for (const job of dropped) {
      job.controller.abort(reason);
      this.#receipt("rejected", job.segment, 0, reason);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.cancelThrough(this.#last.generation, "closed");
    await this.settled();
  }

  /** Resolves when nothing is playing or waiting, so every receipt so far has been sent. */
  async settled(): Promise<void> {
    while (this.#current) await this.#working;
  }

  #refusal(segment: Segment): string | null {
    if (this.#closed) return "closed";
    if (segment.generation <= this.#cancelledThrough) return "stale_generation";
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
      this.#receipt("finished", job.segment, 1);
    } catch (error) {
      const { signal } = job.controller;
      const reason = signal.aborted ? String(signal.reason) : `error: ${error}`;
      if (!job.started) return this.#receipt("rejected", job.segment, 0, reason);
      let played = 0;
      if (job.audioStartedAt !== null && job.durationMs > 0) {
        played = Math.min(1, (performance.now() - job.audioStartedAt) / job.durationMs);
      }
      job.controller.abort(reason); // also stops acts still waiting, if the player failed
      try {
        this.#stage.reset();
      } finally {
        this.#receipt("interrupted", job.segment, played, reason);
      }
    }
  }

  async #perform(job: Job): Promise<void> {
    const { segment, controller: { signal } } = job;
    // Wait for audio before any cue, so a failed synthesis shows nothing.
    const audio = job.synthesis && (await abortable(job.synthesis, signal));
    signal.throwIfAborted();
    job.started = true;
    this.#receipt("started", segment, 0);
    for (const cue of leadIn(segment)) {
      if (cue.type === "delay") await sleep(cue.ms, signal);
      else this.#stage.act(cue.name);
    }
    if (!audio) return;
    this.#stage.caption(segmentText(segment));
    job.durationMs = audio.durationMs;
    job.audioStartedAt = performance.now();
    await Promise.all([
      abortable(this.#player.play(audio, signal), signal),
      this.#performTimedActs(segment, job.audioStartedAt, audio.durationMs, signal),
    ]);
  }

  async #performTimedActs(segment: Segment, startedAt: number, durationMs: number, signal: AbortSignal): Promise<void> {
    for (const { at, name } of timedActs(segment)) {
      await sleep(Math.max(0, startedAt + at * durationMs - performance.now()), signal);
      this.#stage.act(name);
    }
  }

  #receipt(kind: Receipt["kind"], segment: Segment, playedFraction: number, reason?: string): void {
    this.#emit({ kind, segment, time: this.#clock(), playedFraction, ...(reason === undefined ? {} : { reason }) });
  }
}
