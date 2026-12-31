# priestess-runtime

The runtime for Priestess, following architecture v3.2. She is the Arknights character herself: not PRTS, and not
a generic streamer. She talks, remembers, and will play Arknights on her own while you can pause or take over.

**Today this is a text loop with a fake TTS.** The rules are real and tested, memory and tools are in the loop, and
a real model can be plugged in. Her voice, your microphone and the Arknights adapter are not built
yet. `npm run status` lists exactly what is missing.

It is its own Node runtime, not a fork of AIRI. v3.2 still draws an AIRI runtime; that drawing is out of date.

## Run it

Needs Node.js 24 or newer and Python 3.11 or newer. The core has no runtime dependencies.

```bash
npm run demo      # scripted: a reply, a tool call, an interruption
npm run chat      # type to her; a new line interrupts, /stop silences, /correct <text> corrects, /quit leaves
npm run pose      # move her Live2D model by hand: type an act's name, or text for her to mouth
npm run status    # built, fake, not implemented
npm test          # all tests, TypeScript and Python
npm run check     # type check (run `npm install` first: typescript and @types/node, development only)
```

`npm run chat -- --verbose` also shows dropped events, blocked segments, cancelled replies and tool results.

### A real model

Any server that speaks the OpenAI-compatible chat completions protocol works, in the cloud or on your machine. In
`config/runtime.json` set `llm.provider` to `cloud` (needs a key) or `local` (no key), and fill in `llm.baseUrl` (up to
and including `/v1`) and `llm.model`. Put the key in the environment variable named by `llm.apiKeyEnv`:

```bash
PRIESTESS_LLM_API_KEY=... npm run chat
```

The TTS stays fake until phase A, so `runtime.allowSimulated` stays true.

### Her body

Set `stage.kind` to `live2d` and open her model in [VTube Studio](https://denchisoft.com/) with "Start API" turned on;
the first time, click Allow there. Her `[ACT:name]` cues then move the model while she speaks.

Nothing is a clip. `motion.ts` adds a posture, a slow wander, gestures, blinks and the mouth together 60 times a
second, and springs carry her from wherever she is, so any cue may arrive at any moment without a jump. If VTube Studio
is closed she carries on, and reconnects when it is back. Until she has a voice the mouth makes up its syllables.

New acts go in `motion.ts`, and into the persona's `acts` once she may use them. `nod`, `shake_head` and `tilt_head`
exist but are not in persona v1.

### Memory

Set `memory.enabled` to true. Every event is then logged to `memory.path`, a snapshot chosen for the current scene
and audience goes into each prompt, and after `memory.consolidateIdleMs` of quiet the conversation is filed as
episodes. Only real events count: with a fake LLM her own lines are simulated and stay out of memory.

### Other processes

With `runtime.eventPort` set, the core accepts events at `POST http://127.0.0.1:<port>/events`. With
`game.serviceUrl` set, she gets the `play_game` and `game_control` tools.

## Which language each module uses, and why

| Module | Language | Why |
|---|---|---|
| events, director, tools, expression, speech | TypeScript | They stream and cancel all the time, which suits Node's single event loop. Union types make the compiler check that every command and event case is handled. |
| agent | TypeScript | It mostly reads a network stream and passes it on. The model runs elsewhere, cloud or local, behind one OpenAI-compatible client. |
| stage | TypeScript | Movement has to follow the speech queue and be cancelled with it. It drives the model in VTube Studio over a local WebSocket. |
| memory | SQL + TypeScript | The rules about data live in the SQL schema. The committer sits beside the agent, using the SQLite built into Node (WAL and FTS5 included), so a snapshot needs no network call. |
| voice service | Python | FunASR and CosyVoice are Python projects, and FastAPI serves them directly. A slow or crashed model cannot freeze the core. |
| game | Python | Screen reading and input control are best supported there (OpenCV, OCR, ADB). Planning, pause and take-over live in the same process as the input and have their own control endpoint, so they work even if the core hangs. |
| contracts, config | JSON Schema, JSON | Both languages can read them, and editors check them as you type. |
| persona | Markdown + JSON | You edit it by hand, and `git diff` stays readable. |

## Layout

```
contracts/          message, config and persona schemas shared by both languages
config/runtime.json settings; each key is explained in contracts/config.schema.json
persona/            who she is, one folder per version, changed by hand only
core/src/           TypeScript: events, director, tools, runtime, server (event port), integrations (game tools)
  agent/ expression/ memory/ speech/
core/tests/
services/voice/     Python: engine interfaces; the service itself is phase A
services/game/      Python: task loop, receipts, control endpoint; the Arknights adapter and strategy are phase D
docs/architecture.md  the rules, and the choices made where v3.2 left room
```

## Build order

| Phase | Still to build | Already there |
|---|---|---|
| A | Voice service (FastAPI, VAD + FunASR, TTS; CosyVoice is a candidate), microphone, audio output | Real model client, tool rounds, cancel loop, time limits on speech |
| B | Persona text and acting, portrait stage | Cue parsing, rewrite gate, Live2D stage through VTube Studio; persona v1 is a draft |
| C | A model-written summarizer, beliefs and tendencies drawn from episodes | Event log, snapshots, corrections, episode consolidation, source rules |
| D | Arknights screen and input adapter, Arknights strategy | Task loop, ids and receipts, control endpoint, `play_game` tool |
| E | OBS, live chat connector, weighted chat queue | Events, priorities and source authority |

Unbuilt parts have an interface and throw `NotBuiltError` when created. A test enforces this.

## Secrets

`.env` files and keys are ignored by git. Config holds only the *name* of the environment variable with the API key.
