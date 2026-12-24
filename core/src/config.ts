/** Typed configuration. The schema in contracts/config.schema.json documents every key. */

import { readFileSync } from "node:fs";
import { loadContract } from "./contracts.ts";
import { validate } from "./schema.ts";

export interface DirectorConfig {
  readonly priorityUser: number;
  readonly priorityGame: number;
  readonly priorityLiveChat: number;
  readonly ttlUserMs: number;
  readonly ttlGameMs: number;
  readonly ttlLiveChatMs: number;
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
}

export interface ExpressionConfig {
  readonly softMaxChars: number;
  readonly hardMaxChars: number;
  readonly maxDelayMs: number;
  readonly blockedTerms: readonly string[];
}

export interface Config {
  readonly runtime: { readonly allowSimulated: boolean; readonly tickIntervalMs: number };
  readonly director: DirectorConfig;
  readonly llm: LLMConfig;
  readonly expression: ExpressionConfig;
  readonly speech: { readonly tts: "fake" | "voice_service"; readonly prefetch: number; readonly fakeMsPerChar: number };
  readonly stage: { readonly kind: "console" | "portrait" | "live2d" };
  readonly tools: { readonly maxConcurrent: number; readonly timeoutMs: number };
  readonly memory: { readonly path: string };
  readonly game: { readonly title: string; readonly maxObservationAgeMs: number; readonly maxConsecutiveFailures: number };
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
  if (d.priorityUser <= Math.max(d.priorityGame, d.priorityLiveChat)) {
    throw new ConfigError("director.priorityUser must be the highest priority");
  }
  if (config.expression.softMaxChars > config.expression.hardMaxChars) {
    throw new ConfigError("expression.softMaxChars must not exceed hardMaxChars");
  }
  return config;
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
