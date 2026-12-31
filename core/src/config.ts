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
  readonly extraBody?: Readonly<Record<string, unknown>>;
  readonly contextRole?: "system" | "user";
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

export interface VoiceConfig {
  readonly url: string;
  readonly model: string;
  readonly name: string;
  readonly apiKeyEnv: string;
  readonly sampleRate: number;
}

export interface SpeechConfig {
  readonly tts: "fake" | "bailian" | "openai" | "voice_service";
  readonly voice?: VoiceConfig;
  readonly prefetch: number;
  readonly fakeMsPerChar: number;
  readonly synthesisTimeoutMs: number;
  readonly playbackGraceMs: number;
  readonly maxGapMs: number;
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
  readonly stage: { readonly kind: "console" | "portrait" | "live2d"; readonly vtsUrl: string };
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
  if ((config.speech.tts === "bailian" || config.speech.tts === "openai") && !config.speech.voice) {
    throw new ConfigError("speech.voice is needed for a real voice");
  }
  if (config.memory.handoffReserve >= config.memory.snapshotLimit) {
    throw new ConfigError("memory.handoffReserve must be smaller than snapshotLimit");
  }
  return config;
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
