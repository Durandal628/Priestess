import { connectLiveChat, connectOBS, connectSpeechInput, createGameServiceClient } from "./integrations.ts";
import { createVoiceServiceTTS } from "./speech/audio.ts";
import { createPortraitStage } from "./stage.ts";

const BUILT = [
  "events: single entry, validation, duplicates, simulated flag, session and receive time, source authority",
  "director: floor/reply/playback, priorities, cancel by generation, request expiry, start deadline, tool follow-ups",
  "agent: prompt layering, tool rounds in one reply, OpenAI-compatible streaming client for cloud and local models",
  "tools: scheduler, schema checks, callId, inline and task modes, taskId, permission by source, results as events",
  "expression: segments, ACT/DELAY cues, release gate with rewrite, rebinding and recheck",
  "speech: ordered queue, interruption, receipts, synthesis and playback limits, gap limit",
  "voice: CosyVoice on Alibaba Cloud, or any OpenAI-compatible speech server; plays on Windows",
  "stage: continuous motion for the Live2D model open in VTube Studio; the mouth follows the loudness of her voice",
  "persona: versioned loader (the v1 text is a draft)",
  "memory: event log, committer with source rules and change log, snapshots by scene and audience, corrections, episode consolidation",
  "game (core): service client and the play_game / game_control tools; event port for other processes",
  "game (Python): task loop with ids, receipts, single executor, pause and take-over, direct control endpoint",
];
const FAKE = ["LLM: fixed text unless llm.provider is cloud or local", "TTS and player: silent and timed while speech.tts is fake", "stage: console text unless stage.kind is live2d"];

export const UNBUILT: readonly { phase: string; name: string; create: () => unknown }[] = [
  { phase: "A", name: "voice service TTS client", create: createVoiceServiceTTS },
  { phase: "A", name: "microphone input", create: connectSpeechInput },
  { phase: "B", name: "portrait stage", create: createPortraitStage },
  { phase: "D", name: "game service client without a configured URL", create: () => createGameServiceClient("") },
  { phase: "E", name: "OBS output", create: connectOBS },
  { phase: "E", name: "live chat input", create: connectLiveChat },
];
const UNBUILT_PYTHON = [
  "[A] voice service: FastAPI app, VAD + FunASR streaming, TTS (CosyVoice is a candidate)",
  "[D] game service: Arknights screen and input adapter, Arknights strategy",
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
