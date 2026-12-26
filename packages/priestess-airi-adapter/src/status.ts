import { connectLiveChat, connectOBS, createGameServiceClient } from "./integrations.ts";
import { createAudioPlayer, createVoiceServiceRecognizer, createVoiceServiceTTS } from "./audio.ts";

const BUILT = [
  "events: single entry, validation, duplicates, simulated flag, session and receive time, source authority",
  "director: floor/reply/playback, priorities, cancel by generation, request expiry, start deadline, tool follow-ups",
  "agent: AIRI core-agent owns the conversation and the tool rounds; the prompt is layered through its session and context ports; cloud and local models go through xsAI",
  "tools: scheduler, schema checks, callId, inline and task modes, taskId, permission by source, results as events",
  "expression: segments, ACT/DELAY cues, release gate with rewrite, rebinding and recheck",
  "speech: AIRI pipelines-audio with our segmenter and release gate; interruption, receipts, start deadline, synthesis and playback limits, gap limit",
  "persona: versioned loader (the v1 text is a draft)",
  "memory: event log, committer with source rules and change log, snapshots by scene and audience, corrections, episode consolidation",
  "voice: TTS and recognition clients for the voice service; microphone input from the stage page, with interruption",
  "stage: the AIRI stage page plays each released sentence on the avatar with lip sync, shows acts as poses and emotions, and reports when playback ends",
  "game (core): service client and the play_game / game_control tools; event port for other processes",
  "game (Python): task loop with ids, receipts, single executor, pause and take-over, direct control endpoint",
];
const FAKE = [
  "LLM: fixed text unless llm.provider is cloud or local",
  "TTS and player: silent and timed unless speech.tts is voice_service",
  "stage: console text unless stage.kind is airi",
];

export const UNBUILT: readonly { phase: string; name: string; create: () => unknown }[] = [
  { phase: "A", name: "voice service TTS client without a configured URL", create: () => createVoiceServiceTTS("") },
  { phase: "A", name: "voice service recognizer without a configured URL", create: () => createVoiceServiceRecognizer("") },
  { phase: "A", name: "audio output without the stage on Windows and Linux", create: () => createAudioPlayer("win32") },
  { phase: "D", name: "game service client without a configured URL", create: () => createGameServiceClient("") },
  { phase: "E", name: "OBS output", create: connectOBS },
  { phase: "E", name: "live chat input", create: connectLiveChat },
];
const UNBUILT_PYTHON = [
  "[A] voice service: CosyVoice TTS (candidate) and streaming partial transcripts; today it has the macOS system voice and FunASR on whole utterances",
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
