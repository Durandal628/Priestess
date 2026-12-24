/** What is built. A test checks that everything listed as unbuilt really refuses to start. */

import { createLLM } from "./agent/llm.ts";
import { connectLiveChat, connectOBS, connectSpeechInput, createGameServiceClient } from "./integrations.ts";
import { createConsolidator } from "./memory/consolidation.ts";
import { createAudioPlayer, createVoiceServiceTTS } from "./speech/audio.ts";
import { createLive2DStage, createPortraitStage } from "./stage.ts";

const BUILT = [
  "events: single entry, validation, duplicates, simulated flag",
  "director: floor/reply/playback, priorities, cancel by generation, expiry",
  "agent: prompt building and streaming",
  "tools: scheduler, schema checks, callId, TaskResult",
  "expression: segments, ACT/DELAY cues, release gate",
  "speech: ordered queue, interruption, receipts",
  "persona: versioned loader (the v1 text is a draft)",
  "memory: tables, committer, snapshots, search (not connected to the loop until C)",
  "game (Python): control loop with pause and take-over (no game adapter until D)",
];
const FAKE = ["LLM: fixed text", "TTS and player: silent, timed", "stage: console text"];

export const UNBUILT: readonly { phase: string; name: string; create: () => unknown }[] = [
  { phase: "A", name: "cloud LLM client", create: () => createLLM({ provider: "cloud" }) },
  { phase: "A", name: "voice service TTS client", create: createVoiceServiceTTS },
  { phase: "A", name: "audio output", create: createAudioPlayer },
  { phase: "A", name: "microphone input", create: connectSpeechInput },
  { phase: "after A", name: "local LLM client", create: () => createLLM({ provider: "local" }) },
  { phase: "B", name: "portrait stage", create: createPortraitStage },
  { phase: "after B", name: "Live2D stage", create: createLive2DStage },
  { phase: "C", name: "background consolidation", create: createConsolidator },
  { phase: "D", name: "game service client", create: createGameServiceClient },
  { phase: "E", name: "OBS output", create: connectOBS },
  { phase: "E", name: "live chat input", create: connectLiveChat },
];
/** These live in services/ and are tested there. */
const UNBUILT_PYTHON = [
  "[A] voice service: FastAPI app, VAD + FunASR streaming, CosyVoice TTS (candidate)",
  "[D] game service: Arknights screen and input adapter, agent-driven proposer",
];

export function report(): string {
  const indent = (lines: readonly string[]) => lines.map((l) => `  ${l}`);
  return [
    "Built:", ...indent(BUILT),
    "Fake stand-ins:", ...indent(FAKE),
    "Not implemented, core:", ...indent(UNBUILT.map((u) => `[${u.phase}] ${u.name}`)),
    "Not implemented, services:", ...indent(UNBUILT_PYTHON),
  ].join("\n");
}
