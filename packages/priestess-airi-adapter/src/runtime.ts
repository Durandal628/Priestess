import { createChatOrchestratorRuntime, streamFrom } from "@proj-airi/core-agent";
import type { ContextMessage } from "@proj-airi/core-agent";
import type { IntentHandle } from "@proj-airi/pipelines-audio";
import { ContextUpdateStrategy } from "@proj-airi/plugin-protocol/types";
import type { Tool as ModelTool } from "@xsai/shared-chat";
import { rawTool } from "@xsai/tool";
import { sleep } from "@priestess/contracts/async.ts";
import type { Config } from "@priestess/contracts/config.ts";
import type { Persona } from "@priestess/contracts/persona.ts";
import {
  createEvent, eventAuthority, EventIngress, eventText, type Admission, type Event, type Visibility,
} from "@priestess/experience/events.ts";
import { EpisodeConsolidator, type Summarizer } from "@priestess/experience/memory/consolidation.ts";
import { ContextCompiler } from "@priestess/experience/memory/context.ts";
import type { MemoryCommitter, MemoryReader, MemorySnapshot } from "@priestess/experience/memory/store.ts";
import { Director, type Command } from "@priestess/policy/director.ts";
import {
  DuplicateCallId, ToolScheduler, type CallOrigin, type TaskResult, type Tool, type ToolCall,
} from "@priestess/policy/tools.ts";
import type { Player, TTSEngine } from "./audio.ts";
import { segmentId, segmentText } from "./expression/segment.ts";
import type { Model } from "./model.ts";
import { contextEntries, describe, sessionMessages, type ContextEntry, type Turn } from "./prompt.ts";
import { createGatedSpeech, type GatedSpeech, type Receipt } from "./speech.ts";
import type { Stage } from "./stage.ts";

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
  readonly model: Model;
  readonly tts: TTSEngine;
  readonly player: Player;
  readonly stage: Stage;
  readonly tools?: readonly Tool[];
  readonly memory?: RuntimeMemory;
  readonly log?: (message: string) => void;
  readonly clock?: () => number;
}

interface Reply {
  readonly generation: number;
  readonly handle: IntentHandle;
  readonly context: readonly ContextEntry[];
  readonly mine: string[];
  handed: string[];
  returned: number;
  round: number;
  cancelled: boolean;
  done: Promise<void>;
}

const SESSION = "priestess";

function answerOf(result: TaskResult): string {
  if (result.status !== "succeeded") return `[${result.status}] ${result.error ?? ""}`;
  return typeof result.output === "string" ? result.output : JSON.stringify(result.output ?? null);
}

export class Runtime {
  readonly #config: Config;
  readonly #persona: Persona;
  readonly #model: Model;
  readonly #log: (message: string) => void;
  readonly #clock: () => number;
  readonly #simulatedOutput: boolean;
  readonly #simulatedMind: boolean;
  readonly #ingress: EventIngress;
  readonly #director: Director;
  readonly #scheduler: ToolScheduler;
  readonly #speech: GatedSpeech;
  readonly #agent: ReturnType<typeof createChatOrchestratorRuntime>;
  readonly #memory: RuntimeMemory | null;
  readonly #compiler: ContextCompiler | null;
  readonly #consolidator: EpisodeConsolidator | null;
  readonly #replies = new Map<number, Reply>();
  readonly #awaiting = new Set<string>();
  readonly #inlineResults = new Map<string, TaskResult>();
  readonly #closing = new AbortController();
  readonly #ticker: NodeJS.Timeout;
  readonly #startedAt: number;
  #turns: Turn[] = [];
  #lateResults: TaskResult[] = [];
  #latest: Reply | null = null;
  #epoch = 0;
  #lastActivity: number;
  #consolidating: Promise<void> | null = null;
  #closed = false;

  constructor(options: RuntimeOptions) {
    const { config, persona, model, tts, player, stage } = options;
    this.#config = config;
    this.#persona = persona;
    this.#model = model;
    this.#log = options.log ?? (() => {});
    this.#clock = options.clock ?? Date.now;
    this.#simulatedOutput = tts.simulated || player.simulated;
    this.#simulatedMind = model.simulated;
    this.#startedAt = this.#clock();
    this.#lastActivity = this.#startedAt;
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
    this.#speech = createGatedSpeech({
      expression: config.expression,
      limits: config.speech,
      acts: persona.acts,
      isCurrent: (generation) => this.#director.isCurrent(generation),
      tts,
      player,
      stage,
      clock: this.#clock,
      emit: (receipt) => this.#onReceipt(receipt),
      onReleased: (segment, rewritten) => {
        if (rewritten) {
          this.#note("segment_rewritten", { generation: segment.generation, segmentId: segmentId(segment) });
        }
        this.#director.segmentQueued(segment.generation, segmentId(segment));
      },
      onBlocked: (segment, reason) => {
        this.#log(`blocked segment ${segmentId(segment)}: ${reason}`);
        this.#note("segment_blocked", { generation: segment.generation, segmentId: segmentId(segment), reason });
      },
      onProblem: (generation, problem) => this.#log(`reply ${generation}: ${problem}`),
    });
    this.#agent = createChatOrchestratorRuntime({
      session: {
        ensureSession: () => {},
        getSessionMessages: () => sessionMessages(this.#persona, this.#turns, this.#startedAt),
        appendSessionMessage: () => {},
        getSessionGeneration: () => this.#epoch,
      },
      context: { ingest: () => {}, snapshot: () => this.#snapshot() },
      foregroundStream: { patch: () => {}, reset: () => {} },
      llm: {
        stream: (name, provider, conversation, streamOptions) => {
          const limit = AbortSignal.timeout(config.llm.timeoutMs);
          const abortSignal = streamOptions?.abortSignal ? AbortSignal.any([streamOptions.abortSignal, limit]) : limit;
          return streamFrom({ model: name, chatProvider: provider, conversation, options: { ...streamOptions, abortSignal } });
        },
      },
      getActiveSessionId: () => SESSION,
      getActiveProvider: () => "priestess",
      now: this.#clock,
    });
    this.#agent.hooks.onTokenLiteral(async (literal) => this.#write((handle) => handle.writeLiteral(literal)));
    this.#agent.hooks.onTokenSpecial(async (special) => this.#write((handle) => handle.writeSpecial(special)));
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
    for (const reply of replies) reply.cancelled = true;
    this.#epoch++;
    this.#agent.cancelPendingSends(SESSION);
    this.#speech.close();
    await Promise.all(replies.map((reply) => reply.done));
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
          this.#startReply(generation, event);
          break;
        }
        case "cancel_generation": {
          const turn = this.#turn(command.generation);
          if (turn && command.reason !== "expired") turn.interrupted = true;
          const reply = this.#replies.get(command.generation);
          if (reply) {
            reply.cancelled = true;
            for (const callId of reply.mine) this.#awaiting.delete(callId);
          }
          this.#epoch++;
          this.#agent.cancelPendingSends(SESSION);
          this.#speech.cancel(command.generation, command.reason);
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

  #startReply(generation: number, event: Event): void {
    const answering = event.source === "tool" ? event.payload["callId"] : undefined;
    const late = this.#lateResults.filter((r) => r.callId !== answering);
    const answered = typeof answering === "string" && !this.#lateResults.some((r) => r.callId === answering);
    const memory = answered ? undefined : this.#compile(event);
    const reply: Reply = {
      generation,
      handle: this.#speech.open(generation, this.#clock() + this.#config.director.startDeadlineMs),
      context: contextEntries({
        persona: this.#persona, event, toolResults: late, hasTools: this.#scheduler.tools.length > 0,
        ...(memory ? { memory } : {}),
      }),
      mine: [],
      handed: [],
      returned: 0,
      round: 1,
      cancelled: false,
      done: Promise.resolve(),
    };
    const origin: CallOrigin = {
      generation, eventId: event.eventId, authority: eventAuthority(event), visibility: event.visibility,
    };
    this.#latest = reply;
    this.#replies.set(generation, reply);
    const sent = answered ? Promise.resolve() : this.#agent.ingest(describe(event), {
      model: this.#model.name,
      chatProvider: this.#model.provider,
      tools: this.#modelTools(reply, origin),
      temperature: this.#config.llm.temperature,
    }, SESSION);
    reply.done = sent
      .then(() => {
        if (reply.cancelled) return;
        this.#read(reply);
        this.#lateResults = this.#lateResults.filter((r) => !late.includes(r) && r.callId !== answering);
      })
      .catch((error) => {
        if (!reply.cancelled) this.#log(`reply ${generation} failed: ${error}`);
      })
      .then(async () => {
        reply.handle.end();
        await this.#speech.drained(generation);
        for (const callId of reply.mine) {
          this.#awaiting.delete(callId);
          const result = this.#inlineResults.get(callId);
          this.#inlineResults.delete(callId);
          if (result) this.#lateResults.push(result);
        }
        this.#replies.delete(generation);
        if (!this.#closed) this.#carryOut(this.#director.replyFinished(generation, this.#clock()));
      });
  }

  #write(use: (handle: IntentHandle) => void): void {
    const reply = this.#latest;
    if (reply && !reply.cancelled && this.#director.isCurrent(reply.generation)) use(reply.handle);
  }

  #snapshot(): Record<string, ContextMessage[]> {
    const snapshot: Record<string, ContextMessage[]> = {};
    for (const [index, { source, text }] of (this.#latest?.context ?? []).entries()) {
      (snapshot[source] ??= []).push({
        id: `context-${index}`, contextId: source, strategy: ContextUpdateStrategy.ReplaceSelf, text,
        createdAt: this.#clock(),
      });
    }
    return snapshot;
  }

  #modelTools(reply: Reply, origin: CallOrigin): ModelTool[] {
    return this.#scheduler.tools.map((tool) => rawTool({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters as never,
      strict: false,
      execute: (input, { toolCallId, abortSignal }) => this.#call(
        { callId: toolCallId, name: tool.name, arguments: (input ?? {}) as Record<string, unknown>, origin },
        reply,
        abortSignal,
      ),
    }));
  }

  #read(reply: Reply): void {
    for (const callId of reply.handed) this.#inlineResults.delete(callId);
    reply.handed = [];
  }

  async #call(call: ToolCall, reply: Reply, cancelled: AbortSignal | undefined): Promise<string> {
    const running = JSON.stringify({ status: "running", taskId: call.callId });
    if (reply.returned > 0) {
      reply.returned = 0;
      reply.round++;
      this.#read(reply);
    }
    const inline = this.#scheduler.modeOf(call.name) !== "task" && reply.round < this.#config.tools.maxRounds;
    let done: Promise<TaskResult>;
    try {
      if (inline) {
        this.#awaiting.add(call.callId);
        reply.mine.push(call.callId);
      }
      done = this.#scheduler.submit(call);
    } catch (error) {
      if (!(error instanceof DuplicateCallId)) throw error;
      this.#log(`ignored a repeated callId: ${error.message}`);
      reply.returned++;
      return JSON.stringify({ status: "rejected", error: "this callId was already used" });
    }
    if (!inline) {
      reply.returned++;
      return running;
    }
    const waiting = new AbortController();
    const gone = new Promise<null>((resolve) => {
      if (cancelled?.aborted) resolve(null);
      cancelled?.addEventListener("abort", () => resolve(null), { once: true });
    });
    const patience = sleep(this.#config.tools.inlineWaitMs, waiting.signal).then(() => null, () => null);
    const waited = await Promise.race([done, gone, patience]);
    waiting.abort();
    reply.returned++;
    const result = waited ?? this.#inlineResults.get(call.callId);
    if (result && !reply.cancelled) {
      reply.handed.push(call.callId);
      return answerOf(result);
    }
    this.#awaiting.delete(call.callId);
    return running;
  }

  #onToolResult(result: TaskResult, call: ToolCall): void {
    this.#log(`tool ${result.name} (${result.callId}): ${result.status}`);
    const inline = this.#awaiting.has(result.callId);
    if (inline) this.#inlineResults.set(result.callId, result);
    else this.#lateResults.push(result);
    if (this.#closed) return;
    this.publish(createEvent({
      source: "tool",
      kind: "task_result",
      time: result.finishedAt,
      visibility: call.origin?.visibility ?? "internal",
      simulated: this.#simulatedMind,
      payload: {
        ...result,
        followUp: !inline,
        originAuthority: call.origin?.authority ?? "untrusted",
        ...(call.origin ? { originEventId: call.origin.eventId, generation: call.origin.generation } : {}),
      },
    }));
  }

  #onReceipt({ kind, segment, time, reason, playedFraction, audioStartedAt }: Receipt): void {
    const turn = this.#turn(segment.generation);
    let text = "";
    if (kind === "finished" || kind === "interrupted") {
      const characters = [...segmentText(segment)];
      text = characters.slice(0, Math.floor(characters.length * playedFraction)).join("");
      if (turn) turn.heard += text;
    }
    if (this.#closed) return;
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
