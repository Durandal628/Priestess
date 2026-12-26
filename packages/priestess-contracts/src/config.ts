import { readFileSync } from "node:fs";
import { loadContract } from "./contracts.ts";
import { validate } from "./schema.ts";

export interface DirectorConfig {
  readonly priorityUser: number;
  readonly priorityGame: number;
  readonly priorityLiveChat: number;
  readonly priorityTool: number;
  readonly ttlUserMs: number;
  readonly ttlGameMs: number;
  readonly ttlLiveChatMs: number;
  readonly ttlToolMs: number;
  readonly startDeadlineMs: number;
  readonly minConfidence: number;
  readonly floorTimeoutMs: number;
  readonly maxPending: number;
  readonly chatMinChars: number;
  readonly chatMaxChars: number;
}

export interface LLMConfig {
  readonly provider: "fake" | "cloud" | "local";
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyEnv: string;
  readonly timeoutMs: number;
  readonly historyTurns: number;
  readonly temperature: number;
}

export interface Rewrite {
  readonly from: string;
  readonly to: string;
}

export interface ExpressionConfig {
  readonly softMaxChars: number;
  readonly hardMaxChars: number;
  readonly maxDelayMs: number;
  readonly blockedTerms: readonly string[];
  readonly rewrites: readonly Rewrite[];
}

export interface SpeechConfig {
  readonly tts: "fake" | "voice_service";
  readonly asr: "none" | "voice_service";
  readonly serviceUrl: string;
  readonly prefetch: number;
  readonly fakeMsPerChar: number;
  readonly synthesisTimeoutMs: number;
  readonly playbackGraceMs: number;
  readonly maxGapMs: number;
  readonly recognitionTimeoutMs: number;
}

export const STAGE_EMOTIONS = [
  "neutral", "happy", "sad", "angry", "think", "surprised", "awkward", "question", "curious",
] as const;

export interface StageAct {
  readonly act: string;
  readonly emotion: (typeof STAGE_EMOTIONS)[number];
  readonly pose: { readonly [part: string]: number };
}

export interface StageConfig {
  readonly kind: "console" | "airi";
  readonly origin: string;
  readonly settleMs: number;
  readonly acts: readonly StageAct[];
}

export interface ToolsConfig {
  readonly maxConcurrent: number;
  readonly timeoutMs: number;
  readonly inlineWaitMs: number;
  readonly maxRounds: number;
  readonly taskTimeoutMs: number;
}

export interface MemoryConfig {
  readonly path: string;
  readonly enabled: boolean;
  readonly snapshotLimit: number;
  readonly handoffReserve: number;
  readonly consolidateIdleMs: number;
  readonly episodeGapMs: number;
}

export interface GameConfig {
  readonly title: string;
  readonly maxObservationAgeMs: number;
  readonly maxConsecutiveFailures: number;
  readonly serviceUrl: string;
  readonly minConfidence: number;
  readonly pollIntervalMs: number;
}

export interface Config {
  readonly runtime: { readonly allowSimulated: boolean; readonly tickIntervalMs: number; readonly eventPort: number };
  readonly director: DirectorConfig;
  readonly llm: LLMConfig;
  readonly expression: ExpressionConfig;
  readonly speech: SpeechConfig;
  readonly stage: StageConfig;
  readonly tools: ToolsConfig;
  readonly memory: MemoryConfig;
  readonly game: GameConfig;
  readonly persona: { readonly version: string };
}

export class ConfigError extends Error {}

const SCHEMA = loadContract("config");

export function parseConfig(data: unknown): Config {
  try {
    validate(data, SCHEMA, "config");
  } catch (error) {
    throw new ConfigError((error as Error).message);
  }
  const config = data as Config;
  if (!config.runtime.allowSimulated && (config.llm.provider === "fake" || config.speech.tts === "fake")) {
    throw new ConfigError("runtime.allowSimulated must be true while llm.provider or speech.tts is fake");
  }
  const d = config.director;
  if (d.priorityUser <= Math.max(d.priorityGame, d.priorityLiveChat, d.priorityTool)) {
    throw new ConfigError("director.priorityUser must be the highest priority");
  }
  if (config.expression.softMaxChars > config.expression.hardMaxChars) {
    throw new ConfigError("expression.softMaxChars must not exceed hardMaxChars");
  }
  if (config.llm.provider !== "fake" && (!config.llm.baseUrl || !config.llm.model)) {
    throw new ConfigError("llm.baseUrl and llm.model are needed for a real model");
  }
  if ((config.speech.tts === "voice_service" || config.speech.asr === "voice_service") && !config.speech.serviceUrl) {
    throw new ConfigError("speech.serviceUrl is needed for the voice service");
  }
  if (config.stage.kind === "airi" && (!config.runtime.eventPort || !config.stage.origin)) {
    throw new ConfigError("the airi stage needs runtime.eventPort and stage.origin");
  }
  if (config.memory.handoffReserve >= config.memory.snapshotLimit) {
    throw new ConfigError("memory.handoffReserve must be smaller than snapshotLimit");
  }
  return config;
}

function merge(base: unknown, over: unknown): unknown {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(base) || !isObject(over)) return over;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) merged[key] = merge(base[key], value);
  return merged;
}

export function loadConfig(path: string, overridesPath?: string): Config {
  const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
  return parseConfig(overridesPath === undefined ? read(path) : merge(read(path), read(overridesPath)));
}
