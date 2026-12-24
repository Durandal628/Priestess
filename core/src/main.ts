/** Command line: chat, demo and status. */

import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createLLM } from "./agent/llm.ts";
import { sleep } from "./async.ts";
import { loadConfig } from "./config.ts";
import { loadPersona } from "./persona.ts";
import { Runtime } from "./runtime.ts";
import { createAudioPlayer, createVoiceServiceTTS, FakePlayer, FakeTTS } from "./speech/audio.ts";
import { ConsoleStage, createLive2DStage, createPortraitStage } from "./stage.ts";
import { report } from "./status.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function createRuntime(verbose: boolean): Runtime {
  const config = loadConfig(join(ROOT, "config/runtime.json"));
  const fake = config.speech.tts === "fake";
  const stages = { console: () => new ConsoleStage(), portrait: createPortraitStage, live2d: createLive2DStage };
  return new Runtime({
    config,
    persona: loadPersona(join(ROOT, "persona"), config.persona.version),
    llm: createLLM(config.llm),
    tts: fake ? new FakeTTS(config.speech.fakeMsPerChar) : createVoiceServiceTTS(),
    player: fake ? new FakePlayer() : createAudioPlayer(),
    stage: stages[config.stage.kind](),
    log: verbose ? (message) => console.error(`[log] ${message}`) : () => {},
  });
}

async function chat(runtime: Runtime): Promise<void> {
  console.log("Text only: fake LLM, fake TTS. A new line interrupts her. /stop silences her, /quit leaves.");
  for await (const line of createInterface({ input: process.stdin })) {
    const text = line.trim();
    if (text === "/quit") return;
    if (text === "/stop") runtime.stop();
    else if (text) runtime.say(text);
  }
  await runtime.waitIdle();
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
} else if (command === "chat" || command === "demo") {
  const runtime = createRuntime(flags.includes("--verbose"));
  try {
    await (command === "chat" ? chat : demo)(runtime);
  } finally {
    await runtime.close();
  }
  process.stdin.destroy();
} else {
  console.error("usage: node core/src/main.ts chat|demo|status [--verbose]");
  process.exitCode = 2;
}
