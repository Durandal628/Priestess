# Rules

What the code guarantees. Each rule has tests. Items marked **Choice** are decisions made where v3.2 left room;
change them if you meant something else.

```
mic, live chat, control panel, game, playback
        |  one entry
     events --> director --> agent --> expression --> gate --> speech --> stage
                   ^            |                                 |
                   |            +--> tools (independent)          |
                   +-------------- playback receipts <------------+
```

## Events
- Everything enters through `EventIngress`, with all of: eventId, source, kind, time, confidence, visibility,
  simulated, payload. A repeated eventId is ignored.
- With `runtime.allowSimulated` false, simulated events are refused. They are never evidence for memory.
- **Choice:** visibility is `public`, `private` or `internal`. Times are Unix milliseconds.

## Director
- Fixed rules, no LLM, no I/O.
- **Choice:** floor, reply and playback are three separate state variables, not three modes, because she can be
  playing one sentence while generating the next.
  Floor: open, user, priestess. Reply: idle, streaming. Playback: idle, playing.
- **Choice:** only you interrupt her, by mic, typed text or stop. Game events and chat wait, by priority, then age.
- Every reply has a generation number. Cancelling one makes its late text, audio and receipts harmless.
- Requests expire. A chat message too old to answer is dropped.
- **Choice:** she stops as soon as you start speaking, before the words are known. Noise that the VAD reports with
  high confidence will therefore cut her off; `minConfidence` controls this.

## Tools
- Arguments are checked against a strict schema before anything runs. A callId works once, and gives exactly one
  TaskResult: succeeded, failed, rejected, timed_out or cancelled.
- Interrupting her speech does not cancel a tool.
- **Limit:** a result reaches her in the next reply. Answering in the same reply comes with the real LLM (phase A).

## Expression
- Cues are `[ACT:name]` and `[DELAY:seconds]`. Names come from the persona. Bad cues are removed, never spoken.
- A cue belongs to the words after it. A segment, meaning a sentence with its cues, is released or blocked whole.
- The gate blocks stale generations and `blockedTerms`. It is a simple word filter, not content moderation.

## Speech
- Each segment gets exactly one final receipt. `rejected`: nobody heard any of it. `started` is always followed by
  `finished` or `interrupted`.
- Her record of what she said comes only from receipts. After an interruption the next prompt contains the part that
  was heard, estimated from playing time.

## Memory
- One committer writes, enforced by a lock file. A proposal names the versions it was based on. If any changed, all of
  it is refused.
- Every record needs logged, non-simulated evidence, and cannot be more visible than that evidence.
- Snapshots are consistent and filtered by audience: private memory never reaches a public reply.
- **Choice:** episodes and relationship observations are append-only; the other tables can be updated.
- Nothing in memory can change the persona. Tendencies sit beside it.

## Game
- The user always wins. Pause, take over and stop abort input at once, and an action proposed before them is never
  executed after them. Handing back leaves her paused until you resume.
- Old observations are not acted on. Repeated failed checks, or any adapter error, stop her.

# Kept from the old `priestess` folder

That folder is unchanged. Kept: the wording traits that fit her, the chat length limits (2 to 200), Arknights as the
game, and most of `.gitignore`. Not kept: the streamer persona and biography, GPT-SoVITS, Llama 2, the keyword rules,
the empty package layout and the Unsloth cache.
