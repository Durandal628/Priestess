import { sleep } from "./async.ts";
import { NotBuiltError } from "./errors.ts";
import type { Tool } from "./tools.ts";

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

export function connectSpeechInput(): never {
  throw new NotBuiltError("microphone input from the voice service", "A");
}

export function connectOBS(): never {
  throw new NotBuiltError("OBS output", "E");
}

export function connectLiveChat(): never {
  throw new NotBuiltError("live chat input", "E");
}
