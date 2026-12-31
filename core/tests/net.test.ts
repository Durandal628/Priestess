import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { LLMChunk, LLMRequest } from "../src/agent/llm.ts";
import { buildBody, OpenAICompatibleLLM } from "../src/agent/openai.ts";
import { sleep } from "../src/async.ts";
import { createGameServiceClient, createGameTools, type GameTaskState } from "../src/integrations.ts";
import { startEventServer } from "../src/server.ts";
import { ToolScheduler } from "../src/tools.ts";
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

const request: LLMRequest = {
  system: "SYSTEM",
  context: "CONTEXT",
  tools: [{ name: "get_time", description: "time", parameters: { type: "object", additionalProperties: false }, run: async () => 1 }],
  messages: [
    { role: "user", content: "earlier" },
    { role: "assistant", content: "reply" },
    { role: "user", content: "now" },
    { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "get_time", arguments: { zone: "sg" } }] },
    { role: "tool", callId: "c1", name: "get_time", content: "noon" },
  ],
};

test("the request keeps the stable prompt first and puts what changes just before the last user message", () => {
  const body = buildBody(request, "m", 0.5) as { messages: Record<string, unknown>[]; tools: unknown[]; stream: boolean };
  assert.deepEqual(body.messages.map((m) => `${m["role"]}:${m["content"]}`), [
    "system:SYSTEM", "user:earlier", "assistant:reply", "system:CONTEXT", "user:now", "assistant:", "tool:noon",
  ]);
  assert.deepEqual(body.messages[5]!["tool_calls"], [
    { id: "c1", type: "function", function: { name: "get_time", arguments: '{"zone":"sg"}' } },
  ]);
  assert.equal(body.messages[6]!["tool_call_id"], "c1");
  assert.equal(body.stream, true);
  assert.equal(body.tools.length, 1);
});

test("for models that allow one system message, the context goes inside the last user message", () => {
  const body = buildBody(request, "m", 0.5, {}, "user") as { messages: { role: string; content: string }[] };
  assert.deepEqual(body.messages.map((m) => m.role), ["system", "user", "assistant", "user", "assistant", "tool"]);
  assert.match(body.messages[3]!.content, /CONTEXT[^]*now$/);
});

test("streamed text and tool calls split across chunks are put back together", async (t) => {
  let seen: { authorization: string | undefined; body: Record<string, unknown> } | undefined;
  const lines = [
    { choices: [{ delta: { role: "assistant", content: "你" } }] },
    { choices: [{ delta: { content: "好。" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "get_", arguments: "" } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "time", arguments: '{"zo' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ne":"sg"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ];
  const url = await serve(t, (incoming, body, response) => {
    seen = { authorization: incoming.headers.authorization, body: JSON.parse(body) };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const wire = lines.map((l) => `data: ${JSON.stringify(l)}\n\n`).join("") + "data: [DONE]\n\n";
    response.write(wire.slice(0, 37));
    setTimeout(() => response.end(wire.slice(37)), 5);
  });
  const llm = new OpenAICompatibleLLM({ baseUrl: `${url}/v1/`, model: "m", apiKey: "secret", temperature: 0.5 });
  const chunks: LLMChunk[] = [];
  for await (const chunk of llm.stream(request, AbortSignal.timeout(2000))) chunks.push(chunk);
  assert.deepEqual(chunks, [
    { type: "text", text: "你" }, { type: "text", text: "好。" },
    { type: "tool", call: { callId: "call_9", name: "get_time", arguments: { zone: "sg" } } },
  ]);
  assert.equal(seen!.authorization, "Bearer secret");
  assert.equal(seen!.body["model"], "m");
});

test("a refused request is an error, and aborting closes the stream", async (t) => {
  const url = await serve(t, (incoming, _body, response) => {
    if (incoming.url === "/bad/chat/completions") {
      response.writeHead(401);
      return void response.end("no key");
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "一" } }] })}\n\n`);
  });
  const refused = new OpenAICompatibleLLM({ baseUrl: `${url}/bad`, model: "m", apiKey: "", temperature: 0 });
  await assert.rejects(async () => { for await (const _ of refused.stream(request, AbortSignal.timeout(2000))); }, /status 401: no key/);
  const hanging = new OpenAICompatibleLLM({ baseUrl: url, model: "m", apiKey: "", temperature: 0 });
  const controller = new AbortController();
  const got: LLMChunk[] = [];
  await assert.rejects(async () => {
    for await (const chunk of hanging.stream(request, controller.signal)) {
      got.push(chunk);
      controller.abort("stop");
    }
  });
  assert.deepEqual(got, [{ type: "text", text: "一" }]);
});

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
