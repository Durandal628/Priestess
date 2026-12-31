import type { SpeechConfig, VoiceConfig } from "../config.ts";
import { createVoiceServiceTTS, FakeTTS, type Audio, type TTSEngine } from "./audio.ts";

function toAudio(pcm: Uint8Array, sampleRate: number): Audio {
  const whole = pcm.subarray(0, pcm.length - (pcm.length % 2));
  if (!whole.length) throw new Error("the voice service returned no audio");
  return { pcm: whole, sampleRate, durationMs: (whole.length / 2 / sampleRate) * 1000 };
}

async function post(voice: VoiceConfig, apiKey: string, body: object, signal: AbortSignal, headers = {}): Promise<Response> {
  const response = await fetch(voice.url, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), ...headers },
    body: JSON.stringify(body),
  });
  if (response.ok) return response;
  const detail = (await response.text().catch(() => "")).slice(0, 300);
  throw new Error(`voice request failed with status ${response.status}: ${detail}`);
}

/** CosyVoice on Alibaba Cloud Model Studio. Streaming mode is used because it returns the audio itself, not a link. */
export class BailianTTS implements TTSEngine {
  readonly simulated = false;
  readonly #voice: VoiceConfig;
  readonly #apiKey: string;

  constructor(voice: VoiceConfig, apiKey: string) {
    this.#voice = voice;
    this.#apiKey = apiKey;
  }

  async synthesize(text: string, signal: AbortSignal): Promise<Audio> {
    const { model, name, sampleRate } = this.#voice;
    const body = { model, input: { text, voice: name, format: "pcm", sample_rate: sampleRate } };
    const response = await post(this.#voice, this.#apiKey, body, signal, { "x-dashscope-sse": "enable" });
    const parts: Buffer[] = [];
    for (const line of (await response.text()).split("\n")) {
      if (!line.startsWith("data:")) continue;
      const event = JSON.parse(line.slice(5)) as {
        code?: string; message?: string; output?: { audio?: { data?: string } };
      };
      if (event.code) throw new Error(`voice request failed: ${event.code}: ${event.message ?? ""}`);
      if (event.output?.audio?.data) parts.push(Buffer.from(event.output.audio.data, "base64"));
    }
    return toAudio(Buffer.concat(parts), sampleRate);
  }
}

/** Any server with OpenAI's /audio/speech, which is what most locally run voice models offer. */
export class OpenAICompatibleTTS implements TTSEngine {
  readonly simulated = false;
  readonly #voice: VoiceConfig;
  readonly #apiKey: string;

  constructor(voice: VoiceConfig, apiKey: string) {
    this.#voice = voice;
    this.#apiKey = apiKey;
  }

  async synthesize(text: string, signal: AbortSignal): Promise<Audio> {
    const { model, name } = this.#voice;
    const response = await post(this.#voice, this.#apiKey, { model, voice: name, input: text, response_format: "wav" }, signal);
    return decodeWav(new Uint8Array(await response.arrayBuffer()));
  }
}

/** Servers that stream write a wrong length for the audio, so a chunk never reaches past the end of the file. */
export function decodeWav(file: Uint8Array): Audio {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (at: number) => String.fromCharCode(...file.subarray(at, at + 4));
  if (file.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("the voice service did not return a WAV file");
  let sampleRate = 0;
  for (let at = 12; at + 8 <= file.length;) {
    const start = at + 8;
    const size = view.getUint32(at + 4, true);
    if (tag(at) === "fmt " && start + 16 <= file.length) {
      if (view.getUint16(start + 2, true) !== 1 || view.getUint16(start + 14, true) !== 16) {
        throw new Error("the voice service must return 16-bit mono audio");
      }
      sampleRate = view.getUint32(start + 4, true);
    } else if (tag(at) === "data" && sampleRate) {
      return toAudio(file.subarray(start, Math.min(file.length, start + size)), sampleRate);
    }
    at = start + size + (size % 2);
  }
  throw new Error("the voice service returned a WAV file without audio");
}

export function encodeWav({ pcm, sampleRate }: Audio): Buffer {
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

export function createTTS(speech: SpeechConfig, env: NodeJS.ProcessEnv = process.env): TTSEngine {
  if (speech.tts === "fake") return new FakeTTS(speech.fakeMsPerChar);
  if (speech.tts === "voice_service") return createVoiceServiceTTS();
  const voice = speech.voice!;
  const apiKey = voice.apiKeyEnv ? env[voice.apiKeyEnv] ?? "" : "";
  if (voice.apiKeyEnv && !apiKey) throw new Error(`set ${voice.apiKeyEnv} to the voice service's API key`);
  return speech.tts === "bailian" ? new BailianTTS(voice, apiKey) : new OpenAICompatibleTTS(voice, apiKey);
}
