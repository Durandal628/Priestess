import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { sleep } from "@priestess/contracts/async.ts";
import { loadConfig, type Config } from "@priestess/contracts/config.ts";
import { loadPersona } from "@priestess/contracts/persona.ts";
import { MemoryCommitter, MemoryReader } from "@priestess/experience/memory/store.ts";
import {
  createAudioPlayer, createVoiceServiceRecognizer, createVoiceServiceTTS, FakePlayer, FakeTTS,
} from "./audio.ts";
import { connectSpeechInput, createGameServiceClient, createGameTools } from "./integrations.ts";
import { createModel } from "./model.ts";
import { GET_TIME, Runtime, type RuntimeMemory } from "./runtime.ts";
import { startEventServer, type EventServer, type StageRoutes } from "./server.ts";
import { both, ConsoleStage, createAiriStage } from "./stage.ts";
import { report } from "./status.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CHARACTER = fileURLToPath(new URL("../../../characters/priestess", import.meta.url));

function openMemory(config: Config): RuntimeMemory | undefined {
  if (!config.memory.enabled) return undefined;
  const path = join(ROOT, config.memory.path);
  const committer = new MemoryCommitter(path);
  return { committer, reader: new MemoryReader(path) };
}

function createRuntime(config: Config, log: (message: string) => void): { runtime: Runtime; stage?: StageRoutes } {
  const fake = config.speech.tts === "fake";
  const airi = config.stage.kind === "airi" ? createAiriStage(config.stage, log) : undefined;
  const game = config.game.serviceUrl
    ? createGameTools(createGameServiceClient(config.game.serviceUrl), config.game.pollIntervalMs)
    : [];
  const memory = openMemory(config);
  const runtime = new Runtime({
    config,
    persona: loadPersona(CHARACTER, config.persona.version),
    model: createModel(config.llm),
    tts: fake ? new FakeTTS(config.speech.fakeMsPerChar) : createVoiceServiceTTS(config.speech.serviceUrl),
    player: airi ? airi.player : fake ? new FakePlayer() : createAudioPlayer(),
    stage: airi ? both(new ConsoleStage(), airi.stage) : new ConsoleStage(),
    tools: [GET_TIME, ...game],
    log,
    ...(memory ? { memory } : {}),
  });
  if (!airi) return { runtime };
  const speech = connectSpeechInput({
    recognizer: config.speech.asr === "voice_service" ? createVoiceServiceRecognizer(config.speech.serviceUrl) : null,
    publish: (event) => runtime.publish(event),
    timeoutMs: config.speech.recognitionTimeoutMs,
  });
  return {
    runtime,
    stage: { origin: config.stage.origin, link: airi.link, speech, typed: (text) => runtime.say(text) },
  };
}

async function chat(runtime: Runtime): Promise<void> {
  console.log("A new line interrupts her. /stop silences her, /correct <text> corrects her, /quit leaves.");
  for await (const line of createInterface({ input: process.stdin })) {
    const text = line.trim();
    if (text === "/quit") return;
    if (text === "/stop") runtime.stop();
    else if (text.startsWith("/correct ")) runtime.correct(text.slice(9).trim());
    else if (text) runtime.say(text);
  }
  await runtime.waitIdle();
}

async function serve(): Promise<void> {
  console.log("Serving until Ctrl+C.");
  await new Promise<void>((stop) => {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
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

function describe(config: Config, port: number | undefined): string[] {
  const mind = config.llm.provider === "fake" ? "fake LLM" : `${config.llm.provider} model ${config.llm.model}`;
  const voice = config.speech.tts === "fake" ? "fake TTS" : `voice service at ${config.speech.serviceUrl}`;
  const ears = config.speech.asr === "none" ? "no speech recognition" : "speech recognition by the voice service";
  const lines = [`On AIRI core-agent: ${mind}, ${voice}, ${ears}.`];
  if (config.stage.kind === "airi") {
    lines.push(`Stage page: ${config.stage.origin}/priestess?runtime=http://127.0.0.1:${port}`);
  }
  return lines;
}

const COMMANDS = ["chat", "serve", "demo"];
const [command, ...flags] = process.argv.slice(2);
if (command === "status") {
  console.log(report());
} else if (command !== undefined && COMMANDS.includes(command)) {
  const at = flags.indexOf("--config");
  const overrides = at >= 0 ? flags[at + 1] : undefined;
  if (at >= 0 && overrides === undefined) throw new Error("--config needs a file");
  const config = loadConfig(join(ROOT, "config/runtime.json"), overrides === undefined ? undefined : resolve(overrides));
  const verbose = flags.includes("--verbose");
  const log = verbose ? (message: string) => console.error(`[log] ${message}`) : () => {};
  const { runtime, stage } = createRuntime(config, log);
  let server: EventServer | undefined;
  try {
    if (config.runtime.eventPort) {
      server = await startEventServer({
        port: config.runtime.eventPort, publish: (event) => runtime.publish(event), log, ...(stage ? { stage } : {}),
      });
      log(`events accepted on 127.0.0.1:${server.port}`);
    }
    for (const line of describe(config, server?.port)) console.log(line);
    await (command === "chat" ? chat(runtime) : command === "serve" ? serve() : demo(runtime));
  } finally {
    await server?.close();
    await runtime.close();
  }
  process.stdin.destroy();
} else {
  console.error("usage: node src/main.ts chat|serve|demo|status [--config <file>] [--verbose]");
  process.exitCode = 2;
}
