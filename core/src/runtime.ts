import { CharacterAgent, type Turn } from "./agent/agent.ts";
import type { LLMClient, Message } from "./agent/llm.ts";
import { abortable, sleep } from "./async.ts";
import type { Config } from "./config.ts";
import { Director, type Command } from "./director.ts";
import {
  createEvent, eventAuthority, EventIngress, eventText, type Admission, type Event, type Visibility,
} from "./events.ts";
import { ReleaseGate } from "./expression/gate.ts";
import { SegmentParser } from "./expression/parser.ts";
import { segmentId, segmentText, type Segment } from "./expression/segment.ts";
import { EpisodeConsolidator, type Summarizer } from "./memory/consolidation.ts";
import { ContextCompiler } from "./memory/context.ts";
import type { MemoryCommitter, MemoryReader, MemorySnapshot } from "./memory/store.ts";
import type { Persona } from "./persona.ts";
import type { Player, TTSEngine } from "./speech/audio.ts";
import { SpeechQueue, type Receipt } from "./speech/queue.ts";
import type { Stage } from "./stage.ts";
import { DuplicateCallId, ToolScheduler, type CallOrigin, type TaskResult, type Tool, type ToolCall } from "./tools.ts";

export const GET_TIME: Tool = {
  name: "get_time",
  description: "Current local date and time.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
  run: async () => new Date().toString(),
};

export interface RuntimeMemory {
  readonly committer: MemoryCommitter;
  readonly reader: MemoryReader;
  readonly summarizer?: Summarizer;
}

export interface RuntimeOptions {
  readonly config: Config;
  readonly persona: Persona;
  readonly llm: LLMClient;
  readonly tts: TTSEngine;
  readonly player: Player;
  readonly stage: Stage;
  readonly tools?: readonly Tool[];
  readonly memory?: RuntimeMemory;
  /** `problem` marks what the user should see even without the detailed log: she failed to answer or to speak. */
  readonly log?: (message: string, problem?: boolean) => void;
  readonly clock?: () => number;
}

const PENDING = Symbol("pending");

function answerOf(result: TaskResult): string {
  if (result.status !== "succeeded") return `[${result.status}] ${result.error ?? ""}`;
  return typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null);
}

export class Runtime {
  readonly #config: Config;
  readonly #persona: Persona;
  readonly #stage: Stage;
  readonly #log: (message: string, problem?: boolean) => void;
  readonly #player: Player;
  readonly #clock: () => number;
  readonly #simulatedOutput: boolean;
  readonly #simulatedMind: boolean;
  readonly #ingress: EventIngress;
  readonly #director: Director;
  readonly #scheduler: ToolScheduler;
  readonly #speech: SpeechQueue;
  readonly #agent: CharacterAgent;
  readonly #gate: ReleaseGate;
  readonly #memory: RuntimeMemory | null;
  readonly #compiler: ContextCompiler | null;
  readonly #consolidator: EpisodeConsolidator | null;
  readonly #replies = new Map<number, { controller: AbortController; done: Promise<void> }>();
  readonly #awaiting = new Set<string>();
  readonly #inlineResults = new Map<string, TaskResult>();
  readonly #closing = new AbortController();
  readonly #ticker: NodeJS.Timeout;
  #turns: Turn[] = [];
  #lateResults: TaskResult[] = [];
  #lastActivity: number;
  #consolidating: Promise<void> | null = null;
  #closed = false;

  constructor(options: RuntimeOptions) {
    const { config, persona, llm, tts, player, stage } = options;
    this.#config = config;
    this.#persona = persona;
    this.#stage = stage;
    this.#player = player;
    this.#log = options.log ?? (() => {});
    this.#clock = options.clock ?? Date.now;
    this.#simulatedOutput = tts.simulated || player.simulated;
    this.#simulatedMind = llm.simulated !== false;
    this.#lastActivity = this.#clock();
    this.#memory = options.memory ?? null;
    this.#director = new Director(config.director);
    this.#ingress = new EventIngress({
      allowSimulated: config.runtime.allowSimulated,
      clock: this.#clock,
      handler: (event) => this.#onEvent(event),
    });
    this.#scheduler = new ToolScheduler(options.tools ?? [GET_TIME], {
      maxConcurrent: config.tools.maxConcurrent,
      timeoutMs: config.tools.timeoutMs,
      taskTimeoutMs: config.tools.taskTimeoutMs,
      clock: this.#clock,
      onResult: (result, call) => this.#onToolResult(result, call),
    });
    this.#speech = new SpeechQueue({
      tts, player, stage, prefetch: config.speech.prefetch, clock: this.#clock, emit: (r) => this.#onReceipt(r),
      limits: config.speech,
    });
    this.#agent = new CharacterAgent(llm, persona, this.#scheduler.tools);
    this.#gate = new ReleaseGate(
      (g) => this.#director.isCurrent(g), config.expression.blockedTerms, config.expression.rewrites,
    );
    this.#compiler = this.#memory && new ContextCompiler(this.#memory.reader, {
      limit: config.memory.snapshotLimit, handoffReserve: config.memory.handoffReserve,
    });
    this.#consolidator = this.#memory && new EpisodeConsolidator({
      committer: this.#memory.committer,
      reader: this.#memory.reader,
      allowSimulated: false,
      episodeGapMs: config.memory.episodeGapMs,
      clock: this.#clock,
      busy: () => this.#director.speaking || this.#replies.size > 0,
      onCommit: () => this.#compiler?.invalidate(),
      ...(this.#memory.summarizer ? { summarizer: this.#memory.summarizer } : {}),
    });
    this.#ticker = setInterval(() => this.#tick(), config.runtime.tickIntervalMs);
  }

  get turns(): readonly Readonly<Turn>[] {
    return this.#turns;
  }

  get sessionId(): string {
    return this.#ingress.sessionId;
  }

  publish(event: Event): Admission {
    return this.#ingress.publish(event);
  }

  say(text: string): Admission {
    return this.publish(createEvent({
      source: "control_panel", kind: "text", time: this.#clock(), visibility: "private", payload: { text },
    }));
  }

  correct(text: string, retractBeliefId?: string): Admission {
    return this.publish(createEvent({
      source: "control_panel", kind: "correct", time: this.#clock(), visibility: "private",
      payload: { text, ...(retractBeliefId ? { retractBeliefId } : {}) },
    }));
  }

  stop(): Admission {
    return this.publish(createEvent({
      source: "control_panel", kind: "stop", time: this.#clock(), visibility: "internal",
    }));
  }

  cancelTask(taskId: string): boolean {
    return this.#scheduler.cancel(taskId);
  }

  async consolidate(): Promise<number> {
    if (!this.#consolidator) return 0;
    await this.#consolidating;
    return this.#consolidator.run(this.#closing.signal);
  }

  async waitIdle(): Promise<void> {
    const idle = () =>
      this.#ingress.idle && this.#director.idle && this.#speech.idle && this.#scheduler.idle && !this.#replies.size;
    while (!this.#closed && !idle()) await sleep(5);
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#ticker);
    this.#closing.abort("closed");
    const replies = [...this.#replies.values()];
    for (const { controller } of replies) controller.abort("closed");
    await Promise.all(replies.map((r) => r.done));
    await this.#speech.close();
    this.#stage.close?.();
    this.#player.close?.();
    await this.#scheduler.close();
    await this.#consolidating;
    this.#memory?.reader.close();
    this.#memory?.committer.close();
  }

  #onEvent(event: Event): void {
    if (this.#closed) return;
    if (event.source !== "runtime" && event.source !== "playback") this.#lastActivity = this.#clock();
    if (this.#memory) {
      try {
        this.#memory.committer.appendEvent(event);
      } catch (error) {
        this.#log(`could not log event ${event.eventId}: ${error}`);
      }
    }
    if (event.source === "control_panel" && event.kind === "correct") this.#applyCorrection(event);
    this.#carryOut(this.#director.handle(event, this.#clock()));
  }

  #tick(): void {
    if (this.#closed) return;
    this.#carryOut(this.#director.tick(this.#clock()));
    const quiet = this.#clock() - this.#lastActivity >= this.#config.memory.consolidateIdleMs;
    if (!this.#consolidator || this.#consolidating || !quiet || !this.#director.idle || this.#replies.size) return;
    this.#consolidating = this.#consolidator.run(this.#closing.signal)
      .then((count) => {
        if (count) this.#log(`consolidated ${count} episode(s)`);
      })
      .catch((error) => {
        if (!this.#closing.signal.aborted) this.#log(`consolidation failed: ${error}`);
      })
      .finally(() => {
        this.#consolidating = null;
        this.#lastActivity = this.#clock();
      });
  }

  #applyCorrection(event: Event): void {
    this.#compiler?.invalidate();
    const beliefId = event.payload["retractBeliefId"];
    if (!this.#memory || typeof beliefId !== "string" || !beliefId) return;
    try {
      this.#memory.committer.retractBelief(beliefId, event.eventId, `user correction: ${eventText(event)}`);
    } catch (error) {
      this.#log(`correction not applied: ${(error as Error).message}`);
    }
  }

  #note(kind: string, payload: Record<string, unknown>): void {
    if (this.#closed) return;
    this.publish(createEvent({
      source: "runtime", kind, time: this.#clock(), visibility: "internal",
      simulated: this.#simulatedMind || this.#simulatedOutput, payload,
    }));
  }

  #carryOut(commands: readonly Command[]): void {
    for (const command of commands) {
      switch (command.type) {
        case "start_reply": {
          const { generation, request: { event } } = command;
          const history = this.#turns.slice(-this.#config.llm.historyTurns || this.#turns.length);
          this.#turns = [...history, { generation, event, heard: "", interrupted: false }];
          this.#note("reply_started", { generation, eventId: event.eventId, personaVersion: this.#persona.version });
          const controller = new AbortController();
          const done = this.#reply(generation, event, history, controller.signal)
            .finally(() => this.#replies.delete(generation));
          this.#replies.set(generation, { controller, done });
          break;
        }
        case "cancel_generation": {
          const turn = this.#turn(command.generation);
          if (turn && command.reason !== "expired") turn.interrupted = true;
          this.#replies.get(command.generation)?.controller.abort(command.reason);
          this.#speech.cancelThrough(command.generation, command.reason);
          this.#log(`cancelled reply ${command.generation}: ${command.reason}`);
          this.#note("reply_cancelled", { generation: command.generation, reason: command.reason });
          break;
        }
        case "drop_event":
          this.#log(`dropped event ${command.eventId}: ${command.reason}`);
          this.#note("request_dropped", { eventId: command.eventId, reason: command.reason });
      }
    }
  }

  #compile(event: Event): MemorySnapshot | undefined {
    if (!this.#compiler) return undefined;
    const audience: Visibility = event.visibility === "public" ? "public" : "private";
    try {
      return this.#compiler.compile(audience, eventText(event));
    } catch (error) {
      this.#log(`memory snapshot failed: ${error}`);
      return undefined;
    }
  }

  async #reply(generation: number, event: Event, history: readonly Turn[], cancelled: AbortSignal): Promise<void> {
    const parser = new SegmentParser(generation, { ...this.#config.expression, acts: new Set(this.#persona.acts) });
    const answering = event.source === "tool" ? event.payload["callId"] : undefined;
    const late = this.#lateResults.filter((r) => r.callId !== answering);
    const origin: CallOrigin = {
      generation, eventId: event.eventId, authority: eventAuthority(event), visibility: event.visibility,
    };
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.#config.llm.timeoutMs)]);
    const rounds: Message[] = [];
    const mine: string[] = [];
    let handed: string[] = [];
    try {
      await abortable(this.#speech.settled(), signal);
      const answered = typeof answering === "string" && !this.#lateResults.some((r) => r.callId === answering);
      const memory = answered ? undefined : this.#compile(event);
      for (let round = 1; !answered; round++) {
        const calls: ToolCall[] = [];
        let said = "";
        const context = { event, history, toolResults: late, rounds, ...(memory ? { memory } : {}) };
        const chunks = this.#agent.reply(context, signal)[Symbol.asyncIterator]();
        for (let next = await abortable(chunks.next(), signal); !next.done; next = await abortable(chunks.next(), signal)) {
          const chunk = next.value;
          if (chunk.type === "tool") {
            calls.push({ ...chunk.call, origin });
          } else {
            said += chunk.text;
            this.#release(parser.feed(chunk.text));
          }
        }
        this.#release(parser.finish());
        for (const callId of handed) this.#inlineResults.delete(callId);
        if (!calls.length) break;
        const last = round >= this.#config.tools.maxRounds;
        const answers = await Promise.all(calls.map((call) => this.#call(call, mine, last, signal)));
        if (last) break;
        handed = calls.map((c) => c.callId);
        rounds.push(
          { role: "assistant", content: said, toolCalls: calls },
          ...calls.map((call, i): Message => ({ role: "tool", callId: call.callId, name: call.name, content: answers[i]! })),
        );
      }
      this.#lateResults = this.#lateResults.filter((r) => !late.includes(r) && r.callId !== answering);
    } catch (error) {
      if (!cancelled.aborted) this.#log(`reply ${generation} failed: ${error}`, true);
    } finally {
      for (const callId of mine) {
        this.#awaiting.delete(callId);
        const result = this.#inlineResults.get(callId);
        this.#inlineResults.delete(callId);
        if (result) this.#lateResults.push(result);
      }
    }
    for (const problem of parser.problems) this.#log(`reply ${generation}: ${problem}`);
    if (!cancelled.aborted) this.#carryOut(this.#director.replyFinished(generation, this.#clock()));
  }

  async #call(call: ToolCall, mine: string[], detached: boolean, signal: AbortSignal): Promise<string> {
    const task = this.#scheduler.modeOf(call.name) === "task";
    const inline = !task && !detached;
    let done: Promise<TaskResult>;
    try {
      if (inline) {
        this.#awaiting.add(call.callId);
        mine.push(call.callId);
      }
      done = this.#scheduler.submit(call);
    } catch (error) {
      if (!(error instanceof DuplicateCallId)) throw error;
      this.#log(`ignored a repeated callId: ${error.message}`);
      return JSON.stringify({ status: "rejected", error: "this callId was already used" });
    }
    if (!inline) return JSON.stringify({ status: "running", taskId: call.callId });
    const waited = await abortable(
      Promise.race([done, sleep(this.#config.tools.inlineWaitMs).then(() => PENDING)]), signal,
    );
    const result = waited === PENDING ? this.#inlineResults.get(call.callId) : (waited as TaskResult);
    if (result) return answerOf(result);
    this.#awaiting.delete(call.callId);
    return JSON.stringify({ status: "running", taskId: call.callId });
  }

  #onToolResult(result: TaskResult, call: ToolCall): void {
    this.#log(`tool ${result.name} (${result.callId}): ${result.status}`);
    const inline = this.#awaiting.has(result.callId);
    if (inline) this.#inlineResults.set(result.callId, result);
    else this.#lateResults.push(result);
    if (this.#closed) return;
    const visibility = call.origin?.visibility ?? "internal";
    this.publish(createEvent({
      source: "tool",
      kind: "task_result",
      time: result.finishedAt,
      visibility,
      simulated: this.#simulatedMind,
      payload: {
        ...result,
        followUp: !inline,
        originAuthority: call.origin?.authority ?? "untrusted",
        ...(call.origin ? { originEventId: call.origin.eventId, generation: call.origin.generation } : {}),
      },
    }));
  }

  #release(segments: readonly Segment[]): void {
    for (const segment of segments) {
      const decision = this.#gate.check(segment);
      if (!decision.released) {
        this.#log(`blocked segment ${segmentId(segment)}: ${decision.reason}`);
        this.#note("segment_blocked", {
          generation: segment.generation, segmentId: segmentId(segment), reason: decision.reason,
        });
        continue;
      }
      if (decision.rewritten) {
        this.#note("segment_rewritten", { generation: segment.generation, segmentId: segmentId(segment) });
      }
      this.#director.segmentQueued(segment.generation, segmentId(segment));
      this.#speech.submit(decision.segment);
    }
  }

  #onReceipt({ kind, segment, time, reason, playedFraction, audioStartedAt }: Receipt): void {
    if (reason && /^error: |_timeout$|^gap_exceeded$/.test(reason)) {
      this.#log(`sentence ${segmentId(segment)} not spoken in full: ${reason}`, true);
    }
    const turn = this.#turn(segment.generation);
    let text = "";
    if (kind === "finished" || kind === "interrupted") {
      const characters = [...segmentText(segment)];
      text = characters.slice(0, Math.floor(characters.length * playedFraction)).join("");
      if (turn) turn.heard += text;
    }
    const shared = turn?.event.visibility === "public" ? "public" : "private";
    this.publish(createEvent({
      source: "playback",
      kind,
      time,
      visibility: kind === "finished" || kind === "interrupted" ? shared : "internal",
      simulated: this.#simulatedOutput,
      payload: {
        generation: segment.generation, segmentId: segmentId(segment), playedFraction, reason, audioStartedAt,
        ...(text ? { text, estimated: kind === "interrupted" } : {}),
      },
    }));
  }

  #turn(generation: number): Turn | undefined {
    return this.#turns.find((t) => t.generation === generation);
  }
}
