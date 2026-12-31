import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { ConfigError, parseConfig, type SpeechConfig } from "../src/config.ts";
import { Motion } from "../src/motion.ts";
import { loudness, type Audio } from "../src/speech/audio.ts";
import { createTTS, decodeWav } from "../src/speech/voices.ts";
import { readJson } from "./helpers.ts";

const RATE = 24_000;

/** Seconds of tone, each at its own volume. */
function tone(...volumes: number[]): Audio {
  const pcm = Buffer.alloc(volumes.length * RATE * 2);
  for (let i = 0; i < volumes.length * RATE; i++) {
    pcm.writeInt16LE(Math.round(volumes[Math.floor(i / RATE)]! * 32_000 * Math.sin(i / 10)), i * 2);
  }
  return { pcm, sampleRate: RATE, durationMs: volumes.length * 1000 };
}

function encodeWav({ pcm, sampleRate }: Audio): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function serve(t: TestContext, status: number, reply: string | Buffer) {
  const seen: { headers: IncomingHttpHeaders; body: any }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; });
    request.on("end", () => {
      seen.push({ headers: request.headers, body: JSON.parse(body) });
      response.writeHead(status).end(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function speech(tts: SpeechConfig["tts"], url: string, apiKeyEnv = "KEY"): SpeechConfig {
  const { speech } = parseConfig(readJson("config/live.json"));
  return { ...speech, tts, voice: { url, model: "m", name: "v", apiKeyEnv, sampleRate: RATE } };
}

const signal = new AbortController().signal;

test("the live config is valid, and a real voice needs its settings and its key", () => {
  const live = readJson("config/live.json");
  assert.equal(parseConfig(live).runtime.allowSimulated, false);
  assert.throws(() => createTTS(live.speech, {}), /DASHSCOPE_API_KEY/);
  delete live.speech.voice;
  assert.throws(() => parseConfig(live), ConfigError);
});

test("bailian: audio arrives in pieces and is put back together", async (t) => {
  const { pcm } = tone(0.5);
  const lines = [pcm.subarray(0, 1001), pcm.subarray(1001)].map((part) => ({
    output: { type: "sentence-synthesis", finish_reason: "null", audio: { data: Buffer.from(part).toString("base64") } },
  }));
  const last = { output: { finish_reason: "stop", audio: { data: "", url: "https://example.com/a" } } };
  const { url, seen } = await serve(t, 200, [...lines, last].map((l) => `event:result\ndata:${JSON.stringify(l)}\n\n`).join(""));
  const audio = await createTTS(speech("bailian", url), { KEY: "k" }).synthesize("你好。", signal);
  assert.deepEqual(Buffer.from(audio.pcm), Buffer.from(pcm));
  assert.equal(audio.durationMs, 1000);
  assert.equal(seen[0]!.headers.authorization, "Bearer k");
  assert.equal(seen[0]!.headers["x-dashscope-sse"], "enable");
  assert.deepEqual(seen[0]!.body, { model: "m", input: { text: "你好。", voice: "v", format: "pcm", sample_rate: RATE } });
});

test("bailian: refusals and empty answers are errors that say why", async (t) => {
  const refused = await serve(t, 401, '{"code":"InvalidApiKey","message":"no"}');
  await assert.rejects(createTTS(speech("bailian", refused.url), { KEY: "k" }).synthesize("a", signal), /401.*InvalidApiKey/);
  const inStream = await serve(t, 200, 'event:error\ndata:{"code":"Throttling","message":"slow down"}\n\n');
  await assert.rejects(createTTS(speech("bailian", inStream.url), { KEY: "k" }).synthesize("a", signal), /Throttling/);
  const empty = await serve(t, 200, "");
  await assert.rejects(createTTS(speech("bailian", empty.url), { KEY: "k" }).synthesize("a", signal), /no audio/);
});

test("openai: a local server needs no key, and its WAV states its own rate", async (t) => {
  const { url, seen } = await serve(t, 200, encodeWav(tone(0.5)));
  const audio = await createTTS(speech("openai", url, ""), {}).synthesize("你好。", signal);
  assert.equal(audio.sampleRate, RATE);
  assert.equal(audio.durationMs, 1000);
  assert.equal(seen[0]!.headers.authorization, undefined);
  assert.deepEqual(seen[0]!.body, { model: "m", voice: "v", input: "你好。", response_format: "wav" });
});

test("a streamed WAV with a wrong length is read to its end; stereo and other files are refused", () => {
  const wav = encodeWav(tone(0.5));
  wav.writeUInt32LE(0xffffffff, 40);
  assert.equal(decodeWav(wav).durationMs, 1000);
  wav.writeUInt16LE(2, 22);
  assert.throws(() => decodeWav(wav), /mono/);
  assert.throws(() => decodeWav(Buffer.from("not a sound file")), /WAV/);
});

test("the mouth follows the loudness of the voice", () => {
  const audio = tone(0.3, 0, 0.3);
  const levels = loudness(audio)!;
  const motion = new Motion(() => 0.5);
  motion.speak(audio.durationMs, levels);
  const at: number[] = [];
  for (let ms = 0; ms < 3600; ms += 20) at.push(motion.advance(20).mouthOpen);
  assert.ok(at[25]! > 0.8, "a quiet voice still opens it");
  assert.ok(at[75]! < 0.05, "closed in the pause");
  assert.ok(at[125]! > 0.8);
  assert.ok(at.at(-1)! < 0.05, "closed at the end");
  assert.equal(loudness({ pcm: new Uint8Array(), sampleRate: RATE, durationMs: 500 }), undefined);
});
