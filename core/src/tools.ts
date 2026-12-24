/** Runs tool calls. Knows nothing about generations or speech, so interrupting her does not undo work. */

import { abortable, Slots } from "./async.ts";
import { checkSchema, SchemaError, validate, type Schema } from "./schema.ts";

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** `rejected` means it never ran: unknown tool or bad arguments. */
export type TaskStatus = "succeeded" | "failed" | "rejected" | "timed_out" | "cancelled";

export interface TaskResult {
  readonly callId: string;
  readonly name: string;
  readonly status: TaskStatus;
  readonly finishedAt: number;
  readonly output?: unknown;
  readonly error?: string;
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Schema;
  /** Should stop when `signal` aborts. A result that comes later is ignored. */
  run(args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>;
}

export class DuplicateCallId extends Error {}

/** Every accepted callId yields exactly one TaskResult, given to `onResult` and to the awaiting caller. */
export class ToolScheduler {
  readonly #tools = new Map<string, Tool>();
  readonly #slots: Slots;
  readonly #timeoutMs: number;
  readonly #onResult: (result: TaskResult) => void;
  readonly #clock: () => number;
  readonly #usedIds = new Set<string>();
  readonly #running = new Map<string, { controller: AbortController; done: Promise<TaskResult> }>();

  constructor(
    tools: readonly Tool[],
    options: {
      maxConcurrent: number;
      timeoutMs: number;
      onResult?: (result: TaskResult) => void;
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
    this.#onResult = options.onResult ?? (() => {});
    this.#clock = options.clock ?? Date.now;
  }

  get tools(): Tool[] {
    return [...this.#tools.values()];
  }

  get idle(): boolean {
    return this.#running.size === 0;
  }

  /** Start a call without waiting for it. Throws DuplicateCallId if the id was ever used. */
  submit(call: ToolCall): Promise<TaskResult> {
    if (!call.callId || this.#usedIds.has(call.callId)) throw new DuplicateCallId(call.callId);
    this.#usedIds.add(call.callId);
    const controller = new AbortController();
    const done = this.#run(call, controller.signal).then((outcome) => {
      const result: TaskResult = { callId: call.callId, name: call.name, finishedAt: this.#clock(), ...outcome };
      this.#running.delete(call.callId);
      this.#onResult(result);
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
    try {
      validate(call.arguments, tool.parameters, call.name);
    } catch (error) {
      return { status: "rejected", error: (error as Error).message };
    }
    let timeout: AbortSignal | undefined;
    try {
      const output = await this.#slots.run(async () => {
        timeout = AbortSignal.timeout(this.#timeoutMs); // time spent waiting for a slot does not count
        const signal = AbortSignal.any([cancelled, timeout]);
        return abortable(tool.run(call.arguments, signal), signal);
      }, cancelled);
      return { status: "succeeded", output };
    } catch (error) {
      if (cancelled.aborted) return { status: "cancelled", error: "cancelled" };
      if (timeout?.aborted) return { status: "timed_out", error: `no result within ${this.#timeoutMs} ms` };
      return { status: "failed", error: String(error) };
    }
  }
}
