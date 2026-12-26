# Priestess on AIRI

The runtime for Priestess, following architecture v3.2: AIRI is the base, and Priestess is a set of thin packages
on a fork of it. She is the Arknights character herself: not PRTS, and not a generic streamer.

This checkout is AIRI (`moeru-ai/airi`) at commit `892a199996f2f1e57af1bcaff2aad8188e9581ad`, on the branch
`priestess`, with the folders below added. Inside AIRI itself only two things differ: one new page,
`apps/stage-web/src/pages/priestess.vue`, and a few ignore lines in `eslint.config.ts`.

**Today the whole loop runs: you speak or type, AIRI's core-agent answers through a model, the voice service turns
each released sentence into audio, and AIRI's stage page plays it on a Live2D avatar with lip sync and poses. You can
interrupt her by speaking.** Three parts are stand-ins: the model is fake until you point `llm` at a real one, her
voice is the macOS system voice, and the avatar is AIRI's sample model. Memory is off by default and the Arknights
adapter is not connected; `pnpm -F @priestess/airi-adapter status` lists exactly what is missing.

## Run it

Needs Node.js 26, pnpm 11, Python 3.11 or newer and, for speech recognition, `uv`.

```bash
pnpm install --filter "@priestess/airi-adapter..." --ignore-scripts
pnpm -F "@proj-airi/core-agent..." -F "@proj-airi/pipelines-audio..." -F "@proj-airi/provider-inference..." build
```

### Text only

```bash
pnpm -F @priestess/airi-adapter demo      # scripted: a reply, a tool call, an interruption
pnpm -F @priestess/airi-adapter chat      # type to her; a new line interrupts, /stop, /correct <text>, /quit
pnpm -F @priestess/airi-adapter status    # built, fake, not implemented
pnpm -F "@priestess/*" test               # the TypeScript tests
pnpm -F "@priestess/*" typecheck
```

Add `--verbose` to `chat`, `serve` or `demo` to see dropped events, blocked segments, cancelled replies and tool
results.

Python tests: `python3 -m unittest` inside `services/priestess-ml` and `integrations/arknights-world`.

### Voice and avatar

Three processes, each in its own terminal. All of them listen on this machine only.

```bash
# 1. The voice service: speech synthesis and recognition, on port 8765.
cd services/priestess-ml
uv venv --python 3.13 .venv && uv pip install --python .venv/bin/python funasr torch torchaudio    # once
.venv/bin/python -m priestess_voice --asr-hub hf

# 2. The runtime, with the stage and the voice service switched on, on port 8770.
pnpm -F @priestess/airi-adapter serve --config config/stage.json

# 3. AIRI's stage, on port 5173.
pnpm install --filter "@proj-airi/stage-web..." --ignore-scripts && pnpm -F "@proj-airi/stage-web^..." build    # once
pnpm -F @proj-airi/stage-web exec vite --host 127.0.0.1 --port 5173 --strictPort
```

Then open `http://127.0.0.1:5173/priestess` in one browser tab (this exact address: the runtime only answers the
page at `stage.origin`). Click the start button once so the browser may play sound, then type, or switch the
microphone on and speak. Speaking while she talks interrupts her.

- The first start of the voice service downloads the recognition model (SenseVoiceSmall, about 1 GB).
  `--asr-hub hf` takes it from Hugging Face, `--asr-hub ms` from ModelScope. `--tts none` or `--asr none` switch a
  half off, `--device mps` or `--device cuda:0` move recognition off the CPU, `--voice` picks another system voice.
- On another machine, start the voice service there with `--host 0.0.0.0` and put its address in
  `speech.serviceUrl`. The system voice is macOS only; CosyVoice has a place in `priestess_voice/engines.py` but is
  not written.
- `config/stage.json` holds only what differs from `config/runtime.json`. `chat` takes `--config` too, so you can
  type in the terminal while the avatar speaks.
- The avatar is whichever Live2D model is selected in AIRI's own settings (`http://127.0.0.1:5173/settings`). How
  each act looks is the list `stage.acts` in `config/runtime.json`.

### A real model

Any server that speaks the OpenAI-compatible chat completions protocol works. In
`packages/priestess-airi-adapter/config/runtime.json` set `llm.provider` to `cloud` (needs a key) or `local` (no
key), and fill in `llm.baseUrl` (up to and including `/v1`) and `llm.model`. Put the key in the environment variable
named by `llm.apiKeyEnv`:

```bash
PRIESTESS_LLM_API_KEY=... pnpm -F @priestess/airi-adapter chat
```

### Memory, and other processes

Set `memory.enabled` to true to log every event to `memory.path` (inside the adapter package), put a snapshot into
each prompt, and file quiet stretches as episodes. With `runtime.eventPort` set, the runtime accepts events at
`POST http://127.0.0.1:<port>/events`. With `game.serviceUrl` set, she gets the `play_game` and `game_control` tools.

## Layout

```
packages/priestess-contracts/     schemas shared by both languages; config and persona loaders; small helpers
packages/priestess-experience/    the single event entry, and memory (event log, episodes, commits, snapshots)
packages/priestess-policy/        the director (who speaks when) and the tool scheduler (permissions, limits)
packages/priestess-airi-adapter/  what connects them to AIRI:
  src/runtime.ts                    events -> director -> AIRI core-agent -> speech; tools; memory
  src/speech.ts                     AIRI pipelines-audio with our segmenter, release gate, limits and receipts
  src/model.ts  src/prompt.ts       the model provider (and the fake one); what goes into the prompt
  src/expression/                   segments, cues, release gate
  src/stage.ts  src/audio.ts        the link to the stage page; clients for the voice service
  src/main.ts  src/server.ts        chat/serve/demo/status; the event port and the stage routes
  config/runtime.json               settings; each key is explained in priestess-contracts/schemas/config.schema.json
  config/stage.json                 the settings that switch on the stage page and the voice service
apps/stage-web/src/pages/priestess.vue   the stage page: avatar, playback, lip sync, poses, microphone
characters/priestess/             who she is, one folder per version, changed by hand only
services/priestess-ml/            Python voice service: synthesis and recognition over HTTP
integrations/arknights-world/     Python game service: task loop, receipts, control endpoint
docs/priestess/architecture.md    the rules, and the choices made where v3.2 left room
```

## What AIRI does now, and what is still ours

| Part | Who |
|---|---|
| Conversation, tool rounds, model protocol | AIRI `core-agent` with xsAI |
| Ordering of synthesis and playback, intents | AIRI `pipelines-audio` |
| Drawing the avatar, poses, speech detection in the browser | AIRI `stage-ui-live2d`, AIRI's VAD |
| Synthesis and recognition | `services/priestess-ml` |
| Who speaks when, interruption, priorities, time limits | `priestess-policy` |
| Tool permissions by source, inline and task tools, results as events | `priestess-policy` |
| Sentences with cues, release gate, receipts, what she remembers saying | `priestess-airi-adapter` |
| Events and memory | `priestess-experience` |

## Secrets

`.env` files and keys are ignored by git. Config holds only the *name* of the environment variable with the API key.
