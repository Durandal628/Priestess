import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { sleep } from "../src/async.ts";
import { VTubeStudioStage } from "../src/vts.ts";

interface Request {
  readonly messageType: string;
  readonly requestID: string;
  readonly data: any;
}

function textFrame(text: string): Buffer {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
}

function* textsIn(state: { buffer: Buffer }): Generator<string> {
  while (state.buffer.length >= 6) {
    const { buffer } = state;
    const long = (buffer[1]! & 127) === 126;
    const length = long ? buffer.readUInt16BE(2) : buffer[1]! & 127;
    const start = long ? 8 : 6;
    if (buffer.length < start + length) return;
    const mask = buffer.subarray(start - 4, start);
    const body = Buffer.from(buffer.subarray(start, start + length).map((byte, i) => byte ^ mask[i % 4]!));
    state.buffer = buffer.subarray(start + length);
    if ((buffer[0]! & 15) === 1) yield body.toString();
  }
}

/** Stands in for VTube Studio: the same messages, as its public API documents them. */
async function fakeVTubeStudio(t: TestContext, allow = true) {
  const seen: Request[] = [];
  const sockets = new Set<Duplex>();
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const key = `${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
    const accept = createHash("sha1").update(key).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const state = { buffer: Buffer.alloc(0) };
    socket.on("data", (chunk: Buffer) => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      for (const text of textsIn(state)) {
        const message = JSON.parse(text) as Request;
        seen.push(message);
        const answer = (messageType: string, data: object) =>
          socket.write(textFrame(JSON.stringify({ messageType, requestID: message.requestID, data })));
        if (message.messageType === "AuthenticationTokenRequest") {
          if (allow) answer("AuthenticationTokenResponse", { authenticationToken: "good-token" });
          else answer("APIError", { errorID: 50, message: "User has denied API access for your plugin." });
        } else if (message.messageType === "AuthenticationRequest") {
          answer("AuthenticationResponse", { authenticated: message.data.authenticationToken === "good-token" });
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => sockets.forEach((s) => s.destroy());
  const folder = mkdtempSync(join(tmpdir(), "priestess-vts-"));
  const lines: string[] = [];
  const stage = new VTubeStudioStage({
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tokenPath: join(folder, "data/token.txt"), write: (line) => lines.push(line), retryMs: 20,
  });
  t.after(() => {
    stage.close();
    drop();
    server.close();
    rmSync(folder, { recursive: true });
  });
  const frames = () => seen.filter((m) => m.messageType === "InjectParameterDataRequest");
  const count = (type: string) => seen.filter((m) => m.messageType === type).length;
  return { stage, lines, seen, frames, count, drop, tokenPath: join(folder, "data/token.txt") };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    assert.ok(waited < 3000, `timed out waiting for ${what}`);
    await sleep(5);
  }
}

const valueOf = (frame: Request, id: string): number =>
  frame.data.parameterValues.find((p: { id: string }) => p.id === id).value;

test("she asks once for permission, then moves the model many times a second", async (t) => {
  const { stage, frames, count, tokenPath } = await fakeVTubeStudio(t);
  await until(() => frames().length > 10, "frames");
  assert.equal(readFileSync(tokenPath, "utf8"), "good-token");
  assert.equal(count("AuthenticationTokenRequest"), 1);
  assert.equal(frames()[0]!.data.faceFound, true);
  stage.act("look_away");
  await until(() => valueOf(frames().at(-1)!, "FaceAngleX") > 12, "her head to turn");
  stage.caption("你好。", 2000);
  await until(() => valueOf(frames().at(-1)!, "MouthOpen") > 0.3, "her mouth to open");
  stage.reset();
  await until(() => valueOf(frames().at(-1)!, "MouthOpen") < 0.02, "her mouth to close");
});

test("when VTube Studio restarts she reconnects with the saved permission", async (t) => {
  const { frames, count, drop, lines } = await fakeVTubeStudio(t);
  await until(() => frames().length > 3, "frames");
  drop();
  await until(() => lines.some((l) => l.includes("lost VTube Studio")), "the loss to be noticed");
  const before = frames().length;
  await until(() => frames().length > before + 3, "frames after reconnecting");
  assert.equal(count("AuthenticationTokenRequest"), 1);
});

test("a refusal is final and is explained", async (t) => {
  const { stage, frames, lines, count } = await fakeVTubeStudio(t, false);
  await until(() => lines.some((l) => l.includes("did not allow")), "the refusal");
  await sleep(80);
  assert.equal(count("AuthenticationTokenRequest"), 1, "she does not nag");
  assert.equal(frames().length, 0);
  stage.act("neutral");
});
