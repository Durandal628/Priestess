import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { NotBuiltError } from "@priestess/contracts/errors.ts";
import { InvalidEvent, type Admission, type Event } from "@priestess/experience/events.ts";
import type { SpeechInput } from "./integrations.ts";
import type { StageLink, StageMessage } from "./stage.ts";

const MAX_BODY_BYTES = 1_000_000;
const MAX_AUDIO_BYTES = 16_000_000;
const BEAT_MS = 15_000;

export interface EventServer {
  readonly port: number;
  close(): Promise<void>;
}

export interface StageRoutes {
  readonly origin: string;
  readonly link: StageLink;
  readonly speech: SpeechInput;
  typed(text: string): Admission;
}

class Refused extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += (part as Buffer).length;
    if (size > limit) throw new InvalidEvent("body too large");
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const data: unknown = JSON.parse((await readBody(request, MAX_BODY_BYTES)).toString("utf8"));
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Refused(400, "expected an object");
  return data as Record<string, unknown>;
}

export function startEventServer(options: {
  port: number;
  publish: (event: Event) => Admission;
  stage?: StageRoutes;
  log?: (message: string) => void;
}): Promise<EventServer> {
  const log = options.log ?? (() => {});
  const stage = options.stage;
  const server: Server = createServer((request, response) => {
    const origin = request.headers.origin;
    const path = new URL(request.url ?? "/", "http://runtime").pathname;
    const fromStage = stage !== undefined && origin === stage.origin;
    const cors = fromStage ? { "access-control-allow-origin": stage.origin, vary: "origin" } : {};
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json", ...cors });
      response.end(JSON.stringify(body));
    };
    const route = async (): Promise<void> => {
      if (origin !== undefined ? !fromStage : path.startsWith("/stage/")) {
        throw new Refused(403, "this origin may not use the runtime");
      }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type",
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      const at = `${request.method} ${path}`;
      if (at === "GET /health") return reply(200, { ok: true, stagePage: stage ? stage.link.connected : null });
      if (at === "POST /events") {
        const body = (await readBody(request, MAX_BODY_BYTES)).toString("utf8");
        return reply(200, { admission: options.publish(JSON.parse(body) as Event) });
      }
      if (!stage || !path.startsWith("/stage/")) throw new Refused(404, "not found");
      if (at === "GET /stage/stream") {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", ...cors });
        const write = (message: StageMessage) => void response.write(`data: ${JSON.stringify(message)}\n\n`);
        const beat = setInterval(() => response.write(": beat\n\n"), BEAT_MS);
        const detach = stage.link.attach(write, () => response.end());
        response.once("close", () => {
          clearInterval(beat);
          detach();
        });
        return;
      }
      if (request.method === "GET" && path.startsWith("/stage/audio/")) {
        const wav = stage.link.clip(decodeURIComponent(path.slice("/stage/audio/".length)));
        if (!wav) throw new Refused(404, "no such clip");
        response.writeHead(200, {
          "content-type": "audio/wav", "content-length": wav.byteLength, "cache-control": "no-store", ...cors,
        });
        response.end(wav);
        return;
      }
      if (at === "POST /stage/utterance") {
        return reply(200, await stage.speech.utterance(await readBody(request, MAX_AUDIO_BYTES)));
      }
      const body = request.method === "POST" ? await readJson(request) : {};
      if (at === "POST /stage/played") {
        const { id, outcome, detail } = body;
        if (typeof id !== "string" || (outcome !== "ended" && outcome !== "failed")) {
          throw new Refused(400, "expected {id, outcome}");
        }
        return reply(200, { known: stage.link.played(id, outcome, typeof detail === "string" ? detail : undefined) });
      }
      if (at === "POST /stage/mic") {
        if (body["kind"] === "speech_started") return reply(200, { admission: stage.speech.started() });
        if (body["kind"] === "speech_aborted") return reply(200, { admission: stage.speech.aborted() });
        throw new Refused(400, "expected kind speech_started or speech_aborted");
      }
      if (at === "POST /stage/text") {
        const text = typeof body["text"] === "string" ? body["text"].trim() : "";
        if (!text) throw new Refused(400, "expected {text}");
        return reply(200, { admission: stage.typed(text) });
      }
      throw new Refused(404, "not found");
    };
    route().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (response.headersSent) return void response.end();
      if (error instanceof Refused) return reply(error.status, { error: message });
      if (error instanceof InvalidEvent || error instanceof SyntaxError) return reply(400, { error: message });
      if (error instanceof NotBuiltError) return reply(501, { error: message });
      log(`event server: ${message}`);
      reply(500, { error: message });
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections();
        }),
      });
    });
  });
}
