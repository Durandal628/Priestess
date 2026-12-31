import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { abortable, sleep } from "../async.ts";
import type { Audio, Player } from "./audio.ts";

/**
 * Plays through waveOut, which every Windows has. Requests are one line each: `play <rate> <base64 PCM>` answers
 * `playing`, `done?` answers `busy` or `done`, and `stop` answers nothing. The device stays open between sentences.
 * Sound and header live in unmanaged memory because Windows goes on using them after the call returns.
 */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$wave = Add-Type -PassThru -Namespace Priestess -Name Wave -MemberDefinition '
[DllImport("winmm.dll")] public static extern int waveOutOpen(out IntPtr device, uint id, byte[] format, IntPtr callback, IntPtr instance, uint flags);
[DllImport("winmm.dll")] public static extern int waveOutPrepareHeader(IntPtr device, IntPtr header, int size);
[DllImport("winmm.dll")] public static extern int waveOutWrite(IntPtr device, IntPtr header, int size);
[DllImport("winmm.dll")] public static extern int waveOutUnprepareHeader(IntPtr device, IntPtr header, int size);
[DllImport("winmm.dll")] public static extern int waveOutReset(IntPtr device);
[DllImport("winmm.dll")] public static extern int waveOutClose(IntPtr device);
'
$memory = [Runtime.InteropServices.Marshal]
$headerSize = 16 + 4 * [IntPtr]::Size
$flagsAt = 8 + 2 * [IntPtr]::Size
$s = @{ device = [IntPtr]::Zero; rate = 0; header = [IntPtr]::Zero; data = [IntPtr]::Zero }

function Check($code, $what) {
  if ($code -ne 0) { throw "Windows could not play the sound ($what, code $code); is there an output device?" }
}
function Silence {
  if ($s.header -eq [IntPtr]::Zero) { return }
  [void]$wave::waveOutReset($s.device)
  [void]$wave::waveOutUnprepareHeader($s.device, $s.header, $headerSize)
  $memory::FreeHGlobal($s.header)
  $memory::FreeHGlobal($s.data)
  $s.header = [IntPtr]::Zero
  $s.data = [IntPtr]::Zero
}
function CloseDevice {
  Silence
  if ($s.device -ne [IntPtr]::Zero) { [void]$wave::waveOutClose($s.device) }
  $s.device = [IntPtr]::Zero
}
function Play([int]$rate, [byte[]]$pcm) {
  Silence
  if ($s.rate -ne $rate) { CloseDevice }
  if ($s.device -eq [IntPtr]::Zero) {
    $format = [byte[]]([BitConverter]::GetBytes([uint16]1) + [BitConverter]::GetBytes([uint16]1) +
      [BitConverter]::GetBytes([uint32]$rate) + [BitConverter]::GetBytes([uint32]($rate * 2)) +
      [BitConverter]::GetBytes([uint16]2) + [BitConverter]::GetBytes([uint16]16) + [BitConverter]::GetBytes([uint16]0))
    $device = [IntPtr]::Zero
    Check ($wave::waveOutOpen([ref]$device, [uint32]::MaxValue, $format, [IntPtr]::Zero, [IntPtr]::Zero, 0)) 'open'
    $s.device = $device
    $s.rate = $rate
  }
  $s.data = $memory::AllocHGlobal($pcm.Length)
  $memory::Copy($pcm, 0, $s.data, $pcm.Length)
  $s.header = $memory::AllocHGlobal($headerSize)
  $memory::Copy([byte[]](New-Object byte[] $headerSize), 0, $s.header, $headerSize)
  $memory::WriteIntPtr($s.header, 0, $s.data)
  $memory::WriteInt32($s.header, [IntPtr]::Size, $pcm.Length)
  Check ($wave::waveOutPrepareHeader($s.device, $s.header, $headerSize)) 'prepare'
  Check ($wave::waveOutWrite($s.device, $s.header, $headerSize)) 'write'
}

[Console]::Out.WriteLine('ready')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    if ($line -eq 'stop') {
      Silence
    } elseif ($line -eq 'done?') {
      $busy = $s.header -ne [IntPtr]::Zero -and ($memory::ReadInt32($s.header, $flagsAt) -band 1) -eq 0
      [Console]::Out.WriteLine($(if ($busy) { 'busy' } else { 'done' }))
    } else {
      $parts = $line.Split(' ')
      Play ([int]$parts[1]) ([Convert]::FromBase64String($parts[2]))
      [Console]::Out.WriteLine('playing')
    }
  } catch {
    $problem = $_.Exception.Message
    try { CloseDevice } catch { }
    [Console]::Out.WriteLine('error ' + $problem)
  }
}
Start-Sleep -Milliseconds 200
CloseDevice
`;

const START_TIMEOUT_MS = 20_000;
const POLL_MS = 15;

export class WindowsPlayer implements Player {
  readonly simulated = false;
  readonly #process: ChildProcessWithoutNullStreams;
  /** Answers come in the order of the requests. */
  #waiting: { resolve: (line: string) => void; reject: (error: Error) => void }[] = [];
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
      this.#waiting.shift()?.resolve(line);
    });
    const end = (why: string) => {
      this.#ended ??= new Error(`the audio player stopped: ${why}`);
      for (const { reject } of this.#waiting.splice(0)) reject(this.#ended);
    };
    this.#process.on("error", (error) => end(error.message));
    this.#process.on("close", (code) => end(trouble.trim() || `exit code ${code}`));
  }

  /** Resolves once sound can start without delay. */
  static async start(command = "powershell.exe"): Promise<WindowsPlayer> {
    const player = new WindowsPlayer(command);
    try {
      await abortable(player.#answer(), AbortSignal.timeout(START_TIMEOUT_MS));
      return player;
    } catch (error) {
      player.close();
      throw error;
    }
  }

  /**
   * Windows starts a sound some time after it is asked to, so the length of the audio does not say when it has ended:
   * the next sentence, or the end of the program, would cut off the last words. Windows is asked instead.
   */
  async play(audio: Audio, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    // Sent at once, so it can never reach the sentence that follows an interruption.
    const stop = () => this.#process.stdin.write("stop\n");
    signal.addEventListener("abort", stop, { once: true });
    try {
      await this.#ask(`play ${audio.sampleRate} ${Buffer.from(audio.pcm).toString("base64")}`);
      await sleep(audio.durationMs, signal);
      while (await this.#ask("done?") === "busy") await sleep(POLL_MS, signal);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  close(): void {
    this.#process.stdin.end();
  }

  async #ask(line: string): Promise<string> {
    const answer = this.#answer();
    if (!this.#ended) this.#process.stdin.write(`${line}\n`);
    const said = await answer;
    if (said.startsWith("error ")) throw new Error(said.slice(6));
    return said;
  }

  #answer(): Promise<string> {
    if (this.#ended) return Promise.reject(this.#ended);
    return new Promise((resolve, reject) => { this.#waiting.push({ resolve, reject }); });
  }
}

export function createAudioPlayer(): Promise<Player> {
  if (process.platform !== "win32") throw new Error("sound is only built for Windows; set speech.tts to fake here");
  return WindowsPlayer.start();
}
