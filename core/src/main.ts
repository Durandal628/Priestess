import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createLLM } from "./agent/llm.ts";
import { sleep } from "./async.ts";
import { loadConfig, type Config } from "./config.ts";
import { createGameServiceClient, createGameTools } from "./integrations.ts";
import { MemoryCommitter, MemoryReader } from "./memory/store.ts";
import { ACTS } from "./motion.ts";
import { loadPersona } from "./persona.ts";
import { GET_TIME, Runtime, type RuntimeMemory } from "./runtime.ts";
import { startEventServer, type EventServer } from "./server.ts";
import { FakePlayer, loudness, type Player } from "./speech/audio.ts";
import { createAudioPlayer } from "./speech/player.ts";
import { createTTS } from "./speech/voices.ts";
import { ConsoleStage, createPortraitStage, type Stage } from "./stage.ts";
import { report } from "./status.ts";
import { VTubeStudioStage } from "./vts.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function openMemory(config: Config): RuntimeMemory | undefined {
  if (!config.memory.enabled) return undefined;
  const path = join(ROOT, config.memory.path);
  const committer = new MemoryCommitter(path);
  return { committer, reader: new MemoryReader(path) };
}

function createLive2DStage(config: Config): Stage {
  return new VTubeStudioStage({ url: config.stage.vtsUrl, tokenPath: join(ROOT, "data/vts-token.txt") });
}

function createStage(config: Config): Stage {
  if (config.stage.kind === "live2d") return createLive2DStage(config);
  return config.stage.kind === "portrait" ? createPortraitStage() : new ConsoleStage();
}

async function createPlayer(config: Config): Promise<Player> {
  return config.speech.tts === "fake" ? new FakePlayer() : createAudioPlayer();
}

async function createRuntime(config: Config, verbose: boolean): Promise<Runtime> {
  const llm = createLLM(config.llm);
  const tts = createTTS(config.speech);
  const player = await createPlayer(config);
  const game = config.game.serviceUrl
    ? createGameTools(createGameServiceClient(config.game.serviceUrl), config.game.pollIntervalMs)
    : [];
  const memory = openMemory(config);
  return new Runtime({
    config,
    persona: loadPersona(join(ROOT, "persona"), config.persona.version),
    llm,
    tts,
    player,
    stage: createStage(config),
    tools: [GET_TIME, ...game],
    log: (message, problem) => {
      if (verbose || problem) console.error(`[${problem ? "problem" : "log"}] ${message}`);
    },
    ...(memory ? { memory } : {}),
  });
}

async function chat(runtime: Runtime, config: Config): Promise<void> {
  const mind = config.llm.provider === "fake" ? "fake LLM" : `${config.llm.provider} model ${config.llm.model}`;
  const spoken = config.speech.tts === "fake" ? "silent" : `voice ${config.speech.voice?.name}`;
  console.log(`Type to her: ${mind}, ${spoken}. A new line interrupts her.`);
  console.log("/stop silences her, /correct <text> corrects her, /quit leaves.");
  for await (const line of createInterface({ input: process.stdin })) {
    const text = line.trim();
    if (text === "/quit") return;
    if (text === "/stop") runtime.stop();
    else if (text.startsWith("/correct ")) runtime.correct(text.slice(9).trim());
    else if (text) runtime.say(text);
  }
  await runtime.waitIdle();
}

/** Moves her by hand, without a language model: an act's name, or any other text for her to mouth. */
async function pose(config: Config): Promise<void> {
  const stage = createLive2DStage(config);
  console.log(`Acts: ${[...ACTS].join(", ")}. Any other text is spoken. /quit leaves.`);
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const text = line.trim();
      if (text === "/quit") return;
      if (ACTS.has(text)) stage.act(text);
      else if (text) stage.caption(text, text.length * 200);
    }
  } finally {
    stage.close?.();
  }
}

async function demo(runtime: Runtime): Promise<void> {
  for (const line of ["晚上好。", "现在几点？"]) {
    console.log(`\nYou: ${line}`);
    runtime.say(line);
    await runtime.waitIdle();
  }
  console.log("\nYou: 说一段长的。");
  runtime.say("说一段长的。");
  await sleep(1600);
  console.log("\nYou (interrupting): 等一下。");
  runtime.say("等一下。");
  await runtime.waitIdle();
  console.log("\nWhat was heard, according to playback receipts:");
  for (const { generation, heard, interrupted } of runtime.turns) {
    console.log(`  ${generation}. ${heard}${interrupted ? " [interrupted]" : ""}`);
  }
}

/** One sentence through the voice, the speakers and her mouth, without a language model. */
async function voice(config: Config, text: string): Promise<void> {
  const tts = createTTS(config.speech);
  const player = await createPlayer(config);
  const stage = createStage(config);
  const { signal } = new AbortController();
  try {
    const asked = performance.now();
    const audio = await tts.synthesize(text, signal);
    console.log(`Voice ready after ${Math.round(performance.now() - asked)} ms; it lasts ${Math.round(audio.durationMs)} ms.`);
    if (config.stage.kind === "live2d") await sleep(1000);
    stage.caption(text, audio.durationMs, loudness(audio));
    await player.play(audio, signal);
  } finally {
    stage.close?.();
    player.close?.();
  }
}

async function talk(config: Config, verbose: boolean, scene: (runtime: Runtime) => Promise<void>): Promise<void> {
  const runtime = await createRuntime(config, verbose);
  let server: EventServer | undefined;
  try {
    if (config.runtime.eventPort) {
      server = await startEventServer({ port: config.runtime.eventPort, publish: (event) => runtime.publish(event) });
      if (verbose) console.error(`[log] events accepted on 127.0.0.1:${server.port}`);
    }
    await scene(runtime);
  } finally {
    await server?.close();
    await runtime.close();
  }
}

async function main(): Promise<void> {
  const { values, positionals: [command, ...words] } = parseArgs({
    allowPositionals: true,
    options: { verbose: { type: "boolean", default: false }, config: { type: "string", default: "config/runtime.json" } },
  });
  if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));
  const config = () => loadConfig(resolve(ROOT, values.config));
  if (command === "status") return console.log(report());
  if (command === "pose") return pose(config());
  if (command === "voice") return voice(config(), words.join(" ") || "晚上好，博士。能听见我说话吗？");
  if (command === "demo") return talk(config(), values.verbose, demo);
  if (command === "chat") {
    const loaded = config();
    return talk(loaded, values.verbose, (runtime) => chat(runtime, loaded));
  }
  throw new Error("usage: node core/src/main.ts chat|demo|pose|voice|status [--verbose] [--config config/live.json]");
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
process.stdin.destroy();
