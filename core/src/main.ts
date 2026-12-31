import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createLLM } from "./agent/llm.ts";
import { sleep } from "./async.ts";
import { loadConfig, type Config } from "./config.ts";
import { createGameServiceClient, createGameTools } from "./integrations.ts";
import { MemoryCommitter, MemoryReader } from "./memory/store.ts";
import { ACTS } from "./motion.ts";
import { loadPersona } from "./persona.ts";
import { GET_TIME, Runtime, type RuntimeMemory } from "./runtime.ts";
import { startEventServer, type EventServer } from "./server.ts";
import { createAudioPlayer, createVoiceServiceTTS, FakePlayer, FakeTTS } from "./speech/audio.ts";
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

function createRuntime(config: Config, verbose: boolean): Runtime {
  const fake = config.speech.tts === "fake";
  const stages = { console: () => new ConsoleStage(), portrait: createPortraitStage, live2d: () => createLive2DStage(config) };
  const game = config.game.serviceUrl
    ? createGameTools(createGameServiceClient(config.game.serviceUrl), config.game.pollIntervalMs)
    : [];
  const memory = openMemory(config);
  return new Runtime({
    config,
    persona: loadPersona(join(ROOT, "persona"), config.persona.version),
    llm: createLLM(config.llm),
    tts: fake ? new FakeTTS(config.speech.fakeMsPerChar) : createVoiceServiceTTS(),
    player: fake ? new FakePlayer() : createAudioPlayer(),
    stage: stages[config.stage.kind](),
    tools: [GET_TIME, ...game],
    log: verbose ? (message) => console.error(`[log] ${message}`) : () => {},
    ...(memory ? { memory } : {}),
  });
}

async function chat(runtime: Runtime, config: Config): Promise<void> {
  const mind = config.llm.provider === "fake" ? "fake LLM" : `${config.llm.provider} model ${config.llm.model}`;
  console.log(`Text only: ${mind}, fake TTS. A new line interrupts her.`);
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

const [command, ...flags] = process.argv.slice(2);
if (command === "status") {
  console.log(report());
} else if (command === "pose") {
  await pose(loadConfig(join(ROOT, "config/runtime.json")));
  process.stdin.destroy();
} else if (command === "chat" || command === "demo") {
  const config = loadConfig(join(ROOT, "config/runtime.json"));
  const verbose = flags.includes("--verbose");
  const runtime = createRuntime(config, verbose);
  let server: EventServer | undefined;
  try {
    if (config.runtime.eventPort) {
      server = await startEventServer({ port: config.runtime.eventPort, publish: (event) => runtime.publish(event) });
      if (verbose) console.error(`[log] events accepted on 127.0.0.1:${server.port}`);
    }
    await (command === "chat" ? chat(runtime, config) : demo(runtime));
  } finally {
    await server?.close();
    await runtime.close();
  }
  process.stdin.destroy();
} else {
  console.error("usage: node core/src/main.ts chat|demo|pose|status [--verbose]");
  process.exitCode = 2;
}
