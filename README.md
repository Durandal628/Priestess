# priestess-runtime

The runtime for Priestess, following architecture v3.2. She is the Arknights character herself: not PRTS, and not
a generic streamer. She talks, remembers, and will play Arknights on her own while you can pause or take over.

**Today this is a text-only loop on a fake LLM and a fake TTS.** The rules are real and tested; the voice, the
model, the portrait and the game connection are not built yet. `npm run status` lists exactly what is missing.

## Run it

Needs Node.js 24 or newer and Python 3.11 or newer. The core has no runtime dependencies.

```bash
npm run demo      # scripted: a reply, a tool call, an interruption
npm run chat      # type to her; a new line interrupts, /stop silences, /quit leaves
npm run status    # built, fake, not implemented
npm test          # all tests, TypeScript and Python
npm run check     # type check (run `npm install` first: typescript and @types/node, development only)
```

`npm run chat -- --verbose` also shows dropped events, blocked segments and tool results.

## Which language each module uses, and why

| Module | Language | Why |
|---|---|---|
| events, director, tools, expression, speech | TypeScript | They stream and cancel all the time, which suits Node's single event loop. Union types make the compiler check that every command and event case is handled. |
| agent | TypeScript | It mostly reads a network stream and passes it on. The model runs elsewhere, cloud or local. |
| stage | TypeScript | The portrait, and later Live2D (Cubism Web SDK), run in a browser page that OBS can capture. |
| memory | SQL + TypeScript | The rules about data live in the SQL schema. The committer sits beside the agent, using the SQLite built into Node (WAL and FTS5 included), so a snapshot needs no network call. |
| voice service | Python | FunASR and CosyVoice are Python projects, and FastAPI serves them directly. A slow or crashed model cannot freeze the core. |
| game | Python | Screen reading and input control are best supported there (OpenCV, OCR, ADB). Pause and take-over live in the same process as the input, so they work even if the core hangs. |
| contracts, config | JSON Schema, JSON | Both languages can read them, and editors check them as you type. |
| persona | Markdown + JSON | You edit it by hand, and `git diff` stays readable. |

## Layout

```
contracts/          message, config and persona schemas shared by both languages
config/runtime.json settings; each key is explained in contracts/config.schema.json
persona/            who she is, one folder per version, changed by hand only
core/src/           TypeScript: events, director, tools, speech, stage, runtime
  agent/ expression/ memory/ speech/
core/tests/
services/voice/     Python: engine interfaces; the service itself is phase A
services/game/      Python: observe-propose-execute-verify-stop loop; game adapters are phase D
docs/architecture.md  the rules, and the choices made where v3.2 left room
```

## Build order

| Phase | Adds | Now |
|---|---|---|
| A | Cloud LLM, voice service (FastAPI, VAD + FunASR, TTS; CosyVoice is a candidate), microphone, audio output | Cancel loop works, with fakes |
| B | Persona text and acting, portrait stage | Cue parsing works; persona v1 is a draft |
| C | Memory in the loop, background consolidation | Store works and is tested, not connected |
| D | Arknights screen and input, the agent proposing actions | Control loop works, no adapter |
| E | OBS, live chat | Events and priorities are defined |

Unbuilt parts have an interface and throw `NotBuiltError` when created. A test enforces this.

## Secrets

`.env` files and keys are ignored by git. Config holds only the *name* of the environment variable with the API key.
