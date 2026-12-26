import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InvalidEvent, type Admission, type Event } from "./events.ts";

const MAX_BODY_BYTES = 1_000_000;

export interface EventServer {
  readonly port: number;
  close(): Promise<void>;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += (part as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new InvalidEvent("body too large");
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString("utf8");
}

export function startEventServer(options: {
  port: number;
  publish: (event: Event) => Admission;
  log?: (message: string) => void;
}): Promise<EventServer> {
  const log = options.log ?? (() => {});
  const server: Server = createServer((request, response) => {
    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" && request.url === "/health") return reply(200, { ok: true });
    if (request.method !== "POST" || request.url !== "/events") return reply(404, { error: "not found" });
    readBody(request)
      .then((body) => reply(200, { admission: options.publish(JSON.parse(body) as Event) }))
      .catch((error: unknown) => {
        const invalid = error instanceof InvalidEvent || error instanceof SyntaxError;
        if (!invalid) log(`event server: ${error}`);
        reply(invalid ? 400 : 500, { error: error instanceof Error ? error.message : String(error) });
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
