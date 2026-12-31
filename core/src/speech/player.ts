import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { abortable, sleep } from "../async.ts";
import type { Audio, Player } from "./audio.ts";
import { encodeWav } from "./voices.ts";

/**
 * Plays through winmm, which every Windows has. One line in is one WAV in base64, or "stop"; one line out answers it.
 * The sound is copied out of managed memory because Windows goes on reading it after the call returns.
 */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sound = Add-Type -PassThru -Namespace Priestess -Name Sound -MemberDefinition '[DllImport("winmm.dll", EntryPoint = "PlaySoundW")] public static extern int Play(IntPtr sound, IntPtr module, uint flags);'
$held = [IntPtr]::Zero
function Silence {
  [void]$sound::Play([IntPtr]::Zero, [IntPtr]::Zero, 0)
  if ($script:held -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($script:held) }
  $script:held = [IntPtr]::Zero
}
[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    Silence
    if ($line -eq 'stop') { continue }
    $bytes = [Convert]::FromBase64String($line)
    $held = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $held, $bytes.Length)
    if ($sound::Play($held, [IntPtr]::Zero, 7) -eq 0) { throw 'Windows could not play the sound; is there an output device?' }
    [Console]::Out.WriteLine('playing')
  } catch {
    [Console]::Out.WriteLine('error ' + $_.Exception.Message)
  }
}
Silence
`;

const START_TIMEOUT_MS = 20_000;
/** The next sound cuts off the last one, so leave its tail time to come out. */
const TAIL_MS = 80;

export class WindowsPlayer implements Player {
  readonly simulated = false;
  readonly #process: ChildProcessWithoutNullStreams;
  #answer: { resolve: (line: string) => void; reject: (error: Error) => void } | null = null;
  #ended: Error | null = null;

  private constructor(command: string) {
    this.#process = spawn(command, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-OutputFormat", "Text",
      "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64"),
    ], { windowsHide: true });
    let trouble = "";
    this.#process.stderr.on("data", (part) => { trouble = (trouble + part).slice(-500); });
    this.#process.stdin.on("error", () => {});
    createInterface({ input: this.#process.stdout }).on("line", (line) => {
      this.#answer?.resolve(line);
      this.#answer = null;
    });
    const end = (why: string) => {
      this.#ended ??= new Error(`the audio player stopped: ${why}`);
      this.#answer?.reject(this.#ended);
      this.#answer = null;
    };
    this.#process.on("error", (error) => end(error.message));
    this.#process.on("close", (code) => end(trouble.trim() || `exit code ${code}`));
  }

  /** Resolves once sound can start without delay. */
  static async start(command = "powershell.exe"): Promise<WindowsPlayer> {
    const player = new WindowsPlayer(command);
    try {
      await abortable(player.#next(), AbortSignal.timeout(START_TIMEOUT_MS));
      return player;
    } catch (error) {
      player.close();
      throw error;
    }
  }

  async play(audio: Audio, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const answer = this.#next();
    this.#process.stdin.write(`${encodeWav(audio).toString("base64")}\n`);
    try {
      const line = await answer;
      if (line !== "playing") throw new Error(line.replace(/^error /, ""));
      await sleep(audio.durationMs + TAIL_MS, signal);
    } catch (error) {
      if (!this.#ended) this.#process.stdin.write("stop\n");
      throw error;
    }
  }

  close(): void {
    this.#process.stdin.end();
  }

  #next(): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended);
    return new Promise((resolve, reject) => { this.#answer = { resolve, reject }; });
  }
}

export function createAudioPlayer(): Promise<Player> {
  if (process.platform !== "win32") throw new Error("sound is only built for Windows; set speech.tts to fake here");
  return WindowsPlayer.start();
}
