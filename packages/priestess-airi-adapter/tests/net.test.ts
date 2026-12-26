import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { sleep } from "@priestess/contracts/async.ts";
import { createGameServiceClient, createGameTools, type GameTaskState } from "../src/integrations.ts";
import { startEventServer } from "../src/server.ts";
import { ToolScheduler } from "@priestess/policy/tools.ts";
import { event } from "./helpers.ts";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;

async function serve(t: TestContext, handler: Handler): Promise<string> {
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => { body += part; });
    request.on("end", () => handler(request, body, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("other processes post events to the one entry, and bad ones are refused there", async (t) => {
  const seen: string[] = [];
  const server = await startEventServer({
    port: 0,
    publish: (e) => {
      seen.push(e.kind);
      return "accepted";
    },
  });
  t.after(() => server.close());
  const post = (body: string, path = "/events") =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", body }).then(async (r) => [r.status, await r.json()]);
  assert.deepEqual(await post(JSON.stringify(event("game", "notice", "关卡失败"))), [200, { admission: "accepted" }]);
  assert.equal((await post("{"))[0], 400);
  assert.equal((await post("{}", "/else"))[0], 404);
  assert.deepEqual(seen, ["notice"]);
});

test("the game tools start a task, wait for it, and stop the game when cancelled", async (t) => {
  const calls: string[] = [];
  let polls = 0;
  let forever = false;
  const url = await serve(t, (incoming, body, response) => {
    calls.push(`${incoming.method} ${incoming.url} ${body}`.trim());
    const send = (status: number, data: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(data));
    };
    if (incoming.url === "/control") return send(200, { control: JSON.parse(body).command === "stop" ? "stopped" : "paused" });
    const taskId = incoming.method === "POST" ? JSON.parse(body).taskId : decodeURIComponent(incoming.url!.split("/")[2]!);
    const done = !forever && incoming.method === "GET" && ++polls >= 2;
    const state: GameTaskState = { taskId, status: done ? "succeeded" : "running", steps: done ? 7 : 0, detail: done ? "cleared" : "" };
    send(200, state);
  });
  const tools = createGameTools(createGameServiceClient(url), 5);
  const scheduler = new ToolScheduler(tools, { maxConcurrent: 2, timeoutMs: 1000, taskTimeoutMs: 5000 });
  const origin = { generation: 1, eventId: "e", authority: "operator" as const, visibility: "private" as const };
  const result = await scheduler.submit({ callId: "g1", name: "play_game", arguments: { goal: "打到第五层" }, origin });
  assert.deepEqual([result.status, result.taskId, result.output], ["succeeded", "g1", { steps: 7, detail: "cleared" }]);
  assert.match(calls[0]!, /^POST \/tasks \{"taskId":"game-.*","goal":"打到第五层"\}$/);
  const fromChat = await scheduler.submit({
    callId: "g2", name: "play_game", arguments: { goal: "x" }, origin: { ...origin, authority: "untrusted" },
  });
  assert.equal(fromChat.status, "rejected");
  const paused = await scheduler.submit({ callId: "g3", name: "game_control", arguments: { command: "pause" }, origin });
  assert.deepEqual(paused.output, { control: "paused" });
  forever = true;
  const running = scheduler.submit({ callId: "g4", name: "play_game", arguments: { goal: "y" }, origin });
  await sleep(30);
  scheduler.cancel("g4");
  assert.equal((await running).status, "cancelled");
  await sleep(30);
  assert.equal(calls.at(-1), 'POST /control {"command":"stop"}');
});
