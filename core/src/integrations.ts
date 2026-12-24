/** Connections to other programs. NOT IMPLEMENTED. Their input will enter through EventIngress like any other. */

import { NotBuiltError } from "./errors.ts";

export type GameCommand = "start" | "pause" | "resume" | "take_over" | "hand_back" | "stop";

/** The Python game service. It keeps its own control state, so stop works even if this process hangs. */
export interface GameServiceClient {
  control(command: GameCommand): Promise<void>;
}

export function createGameServiceClient(): GameServiceClient {
  throw new NotBuiltError("game service client", "D");
}

/** Receives speech events from the Python voice service. */
export function connectSpeechInput(): never {
  throw new NotBuiltError("microphone input from the voice service", "A");
}

export function connectOBS(): never {
  throw new NotBuiltError("OBS output", "E");
}

export function connectLiveChat(): never {
  throw new NotBuiltError("live chat input", "E");
}
