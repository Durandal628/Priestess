/** Connects the parts. All input arrives through the ingress; the director decides; this carries it out. */

import { CharacterAgent, type Turn } from "./agent/agent.ts";
import type { LLMClient } from "./agent/llm.ts";
import { abortable, sleep } from "./async.ts";
import type { Config } from "./config.ts";
import { Director, type Command } from "./director.ts";
import { createEvent, EventIngress, type Admission, type Event } from "./events.ts";
import { ReleaseGate } from "./expression/gate.ts";
import { SegmentParser } from "./expression/parser.ts";
import { segmentId, segmentText, type Segment } from "./expression/segment.ts";
import type { Persona } from "./persona.ts";
import type { Player, TTSEngine } from "./speech/audio.ts";
import { SpeechQueue, type Receipt } from "./speech/queue.ts";
import type { Stage } from "./stage.ts";
import { DuplicateCallId, ToolScheduler, type TaskResult, type Tool } from "./tools.ts";

export const GET_TIME: Tool = {
  name: "get_time",
  description: "Current local date and time.",
  parameters: { type: "object", additionalProperties: false, properties: {} },
  run: async () => new Date().toString(),
};

export interface RuntimeOptions {
  readonly config: Config;
  readonly persona: Persona;
  readonly llm: LLMClient;
  readonly tts: TTSEngine;
  readonly player: Player;
  readonly stage: Stage;
  readonly tools?: readonly Tool[];
  readonly log?: (message: string) => void;
  readonly clock?: () => number;
}

export class Runtime {
  readonly #config: Config;
  readonly #persona: Persona;
  readonly #log: (message: string) => void;
  readonly #clock: () => number;
  readonly #simulatedOutput: boolean;
  readonly #ingress: EventIngress;
  readonly #director: Director;
  readonly #scheduler: ToolScheduler;
  readonly #speech: SpeechQueue;
  readonly #agent: CharacterAgent;
  readonly #gate: ReleaseGate;
  readonly #replies = new Map<number, { controller: AbortController; done: Promise<void> }>();
  readonly #ticker: NodeJS.Timeout;
  #turns: Turn[] = [];
  #toolResults: TaskResult[] = [];
  #closed = false;

  constructor(options: RuntimeOptions) {
    const { config, persona, llm, tts, player, stage } = options;
    this.#config = config;
    this.#persona = persona;
    this.#log = options.log ?? (() => {});
    this.#clock = options.clock ?? Date.now;
    this.#simulatedOutput = tts.simulated || player.simulated;
    this.#director = new Director(config.director);
    this.#ingress = new EventIngress({
      allowSimulated: config.runtime.allowSimulated,
      handler: (event) => {
        if (!this.#closed) this.#carryOut(this.#director.handle(event, this.#clock()));
      },
    });
    this.#scheduler = new ToolScheduler(options.tools ?? [GET_TIME], {
      ...config.tools,
      clock: this.#clock,
      onResult: (result) => {
        this.#toolResults.push(result);
        this.#log(`tool ${result.name} (${result.callId}): ${result.status}`);
      },
    });
    this.#speech = new SpeechQueue({
      tts, player, stage, prefetch: config.speech.prefetch, clock: this.#clock, emit: (r) => this.#onReceipt(r),
    });
    this.#agent = new CharacterAgent(llm, persona, this.#scheduler.tools);
    this.#gate = new ReleaseGate((g) => this.#director.isCurrent(g), config.expression.blockedTerms);
    this.#ticker = setInterval(
      () => this.#carryOut(this.#director.tick(this.#clock())), config.runtime.tickIntervalMs,
    );
  }

  /** Recent exchanges, with only what was actually heard. */
  get turns(): readonly Readonly<Turn>[] {
    return this.#turns;
  }

  publish(event: Event): Admission {
    return this.#ingress.publish(event);
  }

  /** Text typed by the user. Real input, even while the output is fake. */
  say(text: string): Admission {
    return this.publish(createEvent({
      source: "control_panel", kind: "text", time: this.#clock(), visibility: "private", payload: { text },
    }));
  }

  stop(): Admission {
    return this.publish(createEvent({
      source: "control_panel", kind: "stop", time: this.#clock(), visibility: "internal",
    }));
  }

  async waitIdle(): Promise<void> {
    const idle = () =>
      this.#ingress.idle && this.#director.idle && this.#speech.idle && this.#scheduler.idle && !this.#replies.size;
    while (!this.#closed && !idle()) await sleep(5);
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#ticker);
    const replies = [...this.#replies.values()];
    for (const { controller } of replies) controller.abort("closed");
    await Promise.all(replies.map((r) => r.done));
    await this.#speech.close();
    await this.#scheduler.close();
  }

  #carryOut(commands: readonly Command[]): void {
    for (const command of commands) {
      switch (command.type) {
        case "start_reply": {
          const { generation, request: { event } } = command;
          const history = this.#turns.slice(-this.#config.llm.historyTurns || this.#turns.length);
          this.#turns = [...history, { generation, event, heard: "", interrupted: false }];
          const controller = new AbortController();
          const done = this.#reply(generation, event, history, controller.signal)
            .finally(() => this.#replies.delete(generation));
          this.#replies.set(generation, { controller, done });
          break;
        }
        case "cancel_generation": {
          const turn = this.#turn(command.generation);
          if (turn) turn.interrupted = true;
          this.#replies.get(command.generation)?.controller.abort(command.reason);
          this.#speech.cancelThrough(command.generation, command.reason);
          break;
        }
        case "drop_event":
          this.#log(`dropped event ${command.eventId}: ${command.reason}`);
      }
    }
  }

  async #reply(generation: number, event: Event, history: readonly Turn[], cancelled: AbortSignal): Promise<void> {
    const parser = new SegmentParser(generation, { ...this.#config.expression, acts: new Set(this.#persona.acts) });
    const toolResults = [...this.#toolResults];
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.#config.llm.timeoutMs)]);
    try {
      // An interrupted sentence reports how much was heard; wait for that before building the prompt.
      await abortable(this.#speech.settled(), signal);
      const chunks = this.#agent.reply({ event, history, toolResults }, signal)[Symbol.asyncIterator]();
      // Each wait is abortable, so an LLM client that ignores the signal cannot hold the floor.
      for (let next = await abortable(chunks.next(), signal); !next.done; next = await abortable(chunks.next(), signal)) {
        const chunk = next.value;
        if (chunk.type === "text") {
          this.#release(parser.feed(chunk.text));
          continue;
        }
        try {
          void this.#scheduler.submit(chunk.call);
        } catch (error) {
          if (!(error instanceof DuplicateCallId)) throw error;
          this.#log(`ignored a repeated callId: ${error.message}`);
        }
      }
      this.#release(parser.finish());
      this.#toolResults = this.#toolResults.filter((r) => !toolResults.includes(r)); // she has seen these
    } catch (error) {
      if (!cancelled.aborted) this.#log(`reply ${generation} failed: ${error}`);
    }
    for (const problem of parser.problems) this.#log(`reply ${generation}: ${problem}`);
    if (!cancelled.aborted) this.#carryOut(this.#director.replyFinished(generation, this.#clock()));
  }

  #release(segments: readonly Segment[]): void {
    for (const segment of segments) {
      const decision = this.#gate.check(segment);
      if (!decision.released) {
        this.#log(`blocked segment ${segmentId(segment)}: ${decision.reason}`);
        continue;
      }
      this.#director.segmentQueued(segment.generation, segmentId(segment));
      this.#speech.submit(decision.segment);
    }
  }

  #onReceipt({ kind, segment, time, reason, playedFraction }: Receipt): void {
    const turn = this.#turn(segment.generation);
    if (turn && (kind === "finished" || kind === "interrupted")) {
      const characters = [...segmentText(segment)];
      turn.heard += characters.slice(0, Math.floor(characters.length * playedFraction)).join("");
    }
    this.publish(createEvent({
      source: "playback",
      kind,
      time,
      visibility: "internal",
      simulated: this.#simulatedOutput,
      payload: { generation: segment.generation, segmentId: segmentId(segment), playedFraction, reason },
    }));
  }

  #turn(generation: number): Turn | undefined {
    return this.#turns.find((t) => t.generation === generation);
  }
}
