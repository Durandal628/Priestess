import { abortable, Slots } from "@priestess/contracts/async.ts";
import { authorityRank, type Authority, type Visibility } from "@priestess/experience/events.ts";
import { checkSchema, SchemaError, validate, type Schema } from "@priestess/contracts/schema.ts";

export interface CallOrigin {
  readonly generation: number;
  readonly eventId: string;
  readonly authority: Authority;
  readonly visibility: Visibility;
}

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly origin?: CallOrigin;
}

export type TaskStatus = "succeeded" | "failed" | "rejected" | "timed_out" | "cancelled";

export interface TaskResult {
  readonly callId: string;
  readonly name: string;
  readonly status: TaskStatus;
  readonly finishedAt: number;
  readonly taskId?: string;
  readonly output?: unknown;
  readonly error?: string;
}

export type ToolMode = "inline" | "task";

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Schema;
  readonly mode?: ToolMode;
  readonly requires?: Authority;
  run(args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>;
}

export class DuplicateCallId extends Error {}

export class ToolScheduler {
  readonly #tools = new Map<string, Tool>();
  readonly #slots: Slots;
  readonly #timeoutMs: number;
  readonly #taskTimeoutMs: number;
  readonly #onResult: (result: TaskResult, call: ToolCall) => void;
  readonly #clock: () => number;
  readonly #usedIds = new Set<string>();
  readonly #running = new Map<string, { controller: AbortController; done: Promise<TaskResult> }>();

  constructor(
    tools: readonly Tool[],
    options: {
      maxConcurrent: number;
      timeoutMs: number;
      taskTimeoutMs?: number;
      onResult?: (result: TaskResult, call: ToolCall) => void;
      clock?: () => number;
    },
  ) {
    for (const tool of tools) {
      checkSchema(tool.parameters, tool.name);
      if (tool.parameters["type"] !== "object") throw new SchemaError(`${tool.name}: parameters must be an object`);
      if (this.#tools.has(tool.name)) throw new SchemaError(`${tool.name}: registered twice`);
      this.#tools.set(tool.name, tool);
    }
    this.#slots = new Slots(options.maxConcurrent);
    this.#timeoutMs = options.timeoutMs;
    this.#taskTimeoutMs = options.taskTimeoutMs ?? options.timeoutMs;
    this.#onResult = options.onResult ?? (() => {});
    this.#clock = options.clock ?? Date.now;
  }

  get tools(): Tool[] {
    return [...this.#tools.values()];
  }

  get idle(): boolean {
    return this.#running.size === 0;
  }

  get runningIds(): string[] {
    return [...this.#running.keys()];
  }

  modeOf(name: string): ToolMode {
    return this.#tools.get(name)?.mode ?? "inline";
  }

  submit(call: ToolCall): Promise<TaskResult> {
    if (!call.callId || this.#usedIds.has(call.callId)) throw new DuplicateCallId(call.callId);
    this.#usedIds.add(call.callId);
    const controller = new AbortController();
    const task = this.modeOf(call.name) === "task";
    const done = this.#run(call, controller.signal).then((outcome) => {
      const result: TaskResult = {
        callId: call.callId, name: call.name, finishedAt: this.#clock(), ...(task ? { taskId: call.callId } : {}),
        ...outcome,
      };
      this.#running.delete(call.callId);
      this.#onResult(result, call);
      return result;
    });
    this.#running.set(call.callId, { controller, done });
    return done;
  }

  cancel(callId: string): boolean {
    const entry = this.#running.get(callId);
    entry?.controller.abort();
    return entry !== undefined;
  }

  async close(): Promise<void> {
    const entries = [...this.#running.values()];
    for (const { controller } of entries) controller.abort();
    await Promise.allSettled(entries.map((e) => e.done));
  }

  async #run(call: ToolCall, cancelled: AbortSignal): Promise<Pick<TaskResult, "status" | "output" | "error">> {
    const tool = this.#tools.get(call.name);
    if (!tool) return { status: "rejected", error: `unknown tool ${call.name}` };
    const needed = tool.requires ?? "untrusted";
    const given = call.origin?.authority ?? "untrusted";
    if (authorityRank(given) < authorityRank(needed)) {
      return { status: "rejected", error: `${call.name} needs ${needed} input; this turn came from ${given} input` };
    }
    try {
      validate(call.arguments, tool.parameters, call.name);
    } catch (error) {
      return { status: "rejected", error: (error as Error).message };
    }
    const limit = tool.mode === "task" ? this.#taskTimeoutMs : this.#timeoutMs;
    let timeout: AbortSignal | undefined;
    try {
      const output = await this.#slots.run(async () => {
        timeout = AbortSignal.timeout(limit);
        const signal = AbortSignal.any([cancelled, timeout]);
        return abortable(tool.run(call.arguments, signal), signal);
      }, cancelled);
      return { status: "succeeded", output };
    } catch (error) {
      if (cancelled.aborted) return { status: "cancelled", error: "cancelled" };
      if (timeout?.aborted) return { status: "timed_out", error: `no result within ${limit} ms` };
      return { status: "failed", error: error instanceof Error ? error.message : String(error) };
    }
  }
}
