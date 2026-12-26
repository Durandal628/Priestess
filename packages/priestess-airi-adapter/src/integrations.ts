import { sleep } from "@priestess/contracts/async.ts";
import { NotBuiltError } from "@priestess/contracts/errors.ts";
import { createEvent, type Admission, type Event } from "@priestess/experience/events.ts";
import type { Tool } from "@priestess/policy/tools.ts";
import type { Heard, Recognizer } from "./audio.ts";

export const GAME_COMMANDS = ["start", "pause", "resume", "take_over", "hand_back", "stop"] as const;
export type GameCommand = (typeof GAME_COMMANDS)[number];

export interface GameTaskState {
  readonly taskId: string;
  readonly status: "running" | "succeeded" | "failed" | "cancelled";
  readonly steps: number;
  readonly detail: string;
}

export interface GameServiceClient {
  control(command: GameCommand): Promise<string>;
  startTask(taskId: string, goal: string): Promise<GameTaskState>;
  task(taskId: string): Promise<GameTaskState>;
}

export function createGameServiceClient(baseUrl: string): GameServiceClient {
  if (!baseUrl) throw new NotBuiltError("game service client without game.serviceUrl", "D");
  const root = baseUrl.replace(/\/+$/, "");
  const call = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const response = await fetch(`${root}${path}`, {
      method,
      signal: AbortSignal.timeout(5000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(`game service: ${data["error"] ?? response.status}`);
    return data;
  };
  return {
    control: async (command) => String((await call("POST", "/control", { command }))["control"]),
    startTask: async (taskId, goal) => (await call("POST", "/tasks", { taskId, goal })) as unknown as GameTaskState,
    task: async (taskId) => (await call("GET", `/tasks/${encodeURIComponent(taskId)}`)) as unknown as GameTaskState,
  };
}

let taskCount = 0;

export function createGameTools(client: GameServiceClient, pollIntervalMs: number): Tool[] {
  return [
    {
      name: "play_game",
      description: "Start playing toward a goal in the game. Runs for a long time; the result arrives later.",
      mode: "task",
      requires: "trusted",
      parameters: {
        type: "object", additionalProperties: false, required: ["goal"],
        properties: { goal: { type: "string", minLength: 1, maxLength: 200 } },
      },
      async run(args, signal) {
        const taskId = `game-${Date.now()}-${++taskCount}`;
        let state = await client.startTask(taskId, String(args["goal"]));
        try {
          while (state.status === "running") {
            await sleep(pollIntervalMs, signal);
            state = await client.task(taskId);
          }
        } catch (error) {
          if (signal.aborted) await client.control("stop").catch(() => {});
          throw error;
        }
        if (state.status !== "succeeded") throw new Error(`${state.status}: ${state.detail}`);
        return { steps: state.steps, detail: state.detail };
      },
    },
    {
      name: "game_control",
      description: "Pause, resume or stop your own play.",
      requires: "trusted",
      parameters: {
        type: "object", additionalProperties: false, required: ["command"],
        properties: { command: { type: "string", enum: ["pause", "resume", "stop"] } },
      },
      run: async (args) => ({ control: await client.control(args["command"] as GameCommand) }),
    },
  ];
}

export interface SpeechInput {
  started(): Admission;

  aborted(): Admission;

  utterance(wav: Uint8Array): Promise<Heard>;
}

export function connectSpeechInput(options: {
  recognizer: Recognizer | null;
  publish: (event: Event) => Admission;
  timeoutMs: number;
  clock?: () => number;
}): SpeechInput {
  const clock = options.clock ?? Date.now;
  const heard = (kind: string, confidence = 1, payload: Record<string, unknown> = {}): Admission =>
    options.publish(createEvent({ source: "mic", kind, time: clock(), visibility: "private", confidence, payload }));
  return {
    started: () => heard("speech_started"),
    aborted: () => heard("speech_aborted"),
    async utterance(wav) {
      if (!options.recognizer) {
        heard("speech_aborted");
        throw new NotBuiltError("speech recognition while speech.asr is none", "A");
      }
      try {
        const result = await options.recognizer.recognize(wav, AbortSignal.timeout(options.timeoutMs));
        if (result.text) heard("transcript_final", result.confidence, { text: result.text });
        else heard("speech_aborted");
        return result;
      } catch (error) {
        heard("speech_aborted");
        throw error;
      }
    },
  };
}

export function connectOBS(): never {
  throw new NotBuiltError("OBS output", "E");
}

export function connectLiveChat(): never {
  throw new NotBuiltError("live chat input", "E");
}
