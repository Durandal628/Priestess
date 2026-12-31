import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Motion, type Pose } from "./motion.ts";
import type { Stage } from "./stage.ts";

const PLUGIN = { pluginName: "Priestess Runtime", pluginDeveloper: "Priestess" };
const FRAME_MS = 1000 / 60;
const RETRY_MS = 3000;
const REPLY_TIMEOUT_MS = 15_000;
const MAX_BUFFERED_BYTES = 64 * 1024;

/** VTube Studio's own tracking inputs, so its automatic model setup maps them without any manual work. */
const INPUTS: Readonly<Record<string, (pose: Pose) => number>> = {
  FaceAngleX: (p) => p.angleX,
  FaceAngleY: (p) => p.angleY,
  FaceAngleZ: (p) => p.angleZ,
  EyeOpenLeft: (p) => p.eyesOpen,
  EyeOpenRight: (p) => p.eyesOpen,
  MouthOpen: (p) => p.mouthOpen,
  MouthSmile: (p) => p.smile,
};

interface Reply {
  readonly messageType: string;
  readonly requestID?: string;
  readonly data?: Record<string, unknown>;
}

class RefusedError extends Error {}

export interface VTubeStudioOptions {
  readonly url: string;
  readonly tokenPath: string;
  readonly write?: (line: string) => void;
  readonly motion?: Motion;
  readonly retryMs?: number;
}

/** Drives the model open in VTube Studio. She keeps talking when it is closed; this reconnects by itself. */
export class VTubeStudioStage implements Stage {
  readonly #options: VTubeStudioOptions;
  readonly #write: (line: string) => void;
  readonly #motion: Motion;
  readonly #waiting = new Map<string, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
  readonly #frames: NodeJS.Timeout;
  #socket: WebSocket | null = null;
  #retry: NodeJS.Timeout | undefined;
  #ready = false;
  #closed = false;
  #requests = 0;
  #last = performance.now();
  #said = "";

  constructor(options: VTubeStudioOptions) {
    this.#options = options;
    this.#write = options.write ?? console.log;
    this.#motion = options.motion ?? new Motion();
    this.#frames = setInterval(() => this.#frame(), FRAME_MS);
    this.#connect();
  }

  act(name: string): void {
    this.#write(this.#motion.act(name) ? `    (${name})` : `    (no movement for ${name})`);
  }

  caption(text: string, durationMs: number, loudness?: readonly number[]): void {
    this.#write(`Priestess: ${text}`);
    this.#motion.speak(durationMs, loudness);
  }

  reset(): void {
    this.#motion.reset();
    this.#write("    (interrupted; back to neutral)");
  }

  close(): void {
    this.#closed = true;
    clearInterval(this.#frames);
    clearTimeout(this.#retry);
    this.#socket?.close();
    this.#lost();
  }

  #tell(line: string): void {
    if (line !== this.#said) this.#write(`[stage] ${line}`);
    this.#said = line;
  }

  #connect(): void {
    const socket = new WebSocket(this.#options.url);
    this.#socket = socket;
    socket.addEventListener("open", () => {
      this.#signIn().then(() => {
        this.#ready = true;
        this.#tell("connected to VTube Studio");
      }).catch((error: Error) => {
        if (this.#closed || this.#socket !== socket) return;
        this.#tell(error.message);
        if (error instanceof RefusedError) this.close();
        else socket.close();
      });
    });
    socket.addEventListener("message", ({ data }) => this.#receive(String(data)));
    socket.addEventListener("error", () => {});
    socket.addEventListener("close", () => {
      if (this.#socket !== socket) return;
      const was = this.#ready;
      this.#lost();
      if (this.#closed) return;
      if (was) this.#tell("lost VTube Studio; reconnecting");
      else if (!this.#said) this.#tell(`waiting for VTube Studio at ${this.#options.url} (is its plugin API turned on?)`);
      this.#retry = setTimeout(() => this.#connect(), this.#options.retryMs ?? RETRY_MS);
    });
  }

  #lost(): void {
    this.#ready = false;
    this.#socket = null;
    for (const { reject } of this.#waiting.values()) reject(new Error("the connection to VTube Studio closed"));
    this.#waiting.clear();
  }

  async #signIn(): Promise<void> {
    const saved = this.#savedToken();
    if (saved && await this.#authenticate(saved)) return;
    this.#tell("click Allow in the VTube Studio window");
    const reply = await this.#request("AuthenticationTokenRequest", PLUGIN, Infinity);
    const token = reply.data?.["authenticationToken"];
    if (typeof token !== "string") {
      throw new RefusedError("VTube Studio did not allow this program; restart it to be asked again");
    }
    mkdirSync(dirname(this.#options.tokenPath), { recursive: true });
    writeFileSync(this.#options.tokenPath, token, { mode: 0o600 });
    if (!await this.#authenticate(token)) throw new Error("VTube Studio rejected its own token; trying again");
  }

  #savedToken(): string {
    try {
      return readFileSync(this.#options.tokenPath, "utf8").trim();
    } catch {
      return "";
    }
  }

  async #authenticate(authenticationToken: string): Promise<boolean> {
    const reply = await this.#request("AuthenticationRequest", { ...PLUGIN, authenticationToken });
    return reply.data?.["authenticated"] === true;
  }

  #request(messageType: string, data: object, timeoutMs = REPLY_TIMEOUT_MS): Promise<Reply> {
    const requestID = `r${++this.#requests}`;
    return new Promise((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs)
        ? setTimeout(() => settle(() => reject(new Error(`VTube Studio did not answer ${messageType}`))), timeoutMs)
        : undefined;
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        this.#waiting.delete(requestID);
        finish();
      };
      this.#waiting.set(requestID, {
        resolve: (reply) => settle(() => resolve(reply)),
        reject: (error) => settle(() => reject(error)),
      });
      this.#send(messageType, data, requestID);
    });
  }

  #send(messageType: string, data: object, requestID: string): void {
    this.#socket?.send(JSON.stringify({
      apiName: "VTubeStudioPublicAPI", apiVersion: "1.0", requestID, messageType, data,
    }));
  }

  #receive(text: string): void {
    let reply: Reply;
    try {
      reply = JSON.parse(text) as Reply;
    } catch {
      return;
    }
    const waiting = this.#waiting.get(reply.requestID ?? "");
    if (waiting) waiting.resolve(reply);
    else if (reply.messageType === "APIError") this.#tell(`VTube Studio: ${reply.data?.["message"] ?? "unknown error"}`);
  }

  #frame(): void {
    const now = performance.now();
    const pose = this.#motion.advance(now - this.#last);
    this.#last = now;
    if (!this.#ready || !this.#socket || this.#socket.bufferedAmount > MAX_BUFFERED_BYTES) return;
    const parameterValues = Object.entries(INPUTS).map(([id, read]) => ({ id, value: Number(read(pose).toFixed(4)) }));
    this.#send("InjectParameterDataRequest", { faceFound: true, mode: "set", parameterValues }, "frame");
  }
}
