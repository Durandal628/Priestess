# Rules

What the code guarantees. Each rule has tests. Items marked **Choice** are decisions made where v3.2 left room;
change them if you meant something else.

```
mic, live chat, control panel, game, playback, tool results, decisions
        |  one entry                                  (all logged to memory)
     events --> director --> agent --> expression --> gate --> speech --> stage
                             (AIRI core-agent)                (AIRI pipelines-audio)
        ^          ^          | ^                                 |
        |          |          v |  results in the same reply      |
        |          |         tools --> game service (Python)      |
        +----------+---- late results, playback receipts <--------+
```

## Events
- Everything enters through `EventIngress`, with all of: eventId, source, kind, time, confidence, visibility,
  simulated, payload. A repeated eventId is ignored. The entry adds sessionId and receivedAt when they are absent.
- Sources: mic, live_chat, control_panel, game, playback, tool, runtime. `runtime` events record decisions: a reply
  started (with the persona version), a reply cancelled, a request dropped, a segment blocked or rewritten.
- With `runtime.allowSimulated` false, simulated events are refused. They are never evidence for memory.
- Who may give orders is a property of the source, separate from confidence: control_panel and mic are the operator,
  game is trusted, live_chat is untrusted. A tool result inherits the authority of the input that led to the call.
- **Choice:** visibility is `public`, `private` or `internal`. Times are Unix milliseconds.

## Director
- Fixed rules, no LLM, no I/O.
- **Choice:** floor, reply and playback are three separate state variables, not three modes, because she can be
  playing one sentence while generating the next.
  Floor: open, user, priestess. Reply: idle, streaming. Playback: idle, playing.
- **Choice:** only you interrupt her, by mic, typed text, a correction or stop. Game notices, chat and late tool
  results wait, by priority, then age.
- Every reply has a generation number. Cancelling one makes its late text, audio and receipts harmless.
- Two time limits. A request expires while it waits for a reply to start (`ttl*Ms`). A reply that has started but
  made no sound by `startDeadlineMs` is cancelled silently and is not counted as interrupted.
- **Choice:** she stops as soon as you start speaking, before the words are known. Noise that the VAD reports with
  high confidence will therefore cut her off; `minConfidence` controls this.

## Tools
- Arguments are checked against a strict schema before anything runs. A callId works once, and gives exactly one
  TaskResult: succeeded, failed, rejected, timed_out or cancelled.
- A tool may require an authority. A call made in a turn that an untrusted input started is rejected for such a
  tool, and she is told why.
- Inline tools are awaited inside the reply for up to `tools.inlineWaitMs`; the result goes back to the model and she
  continues in the same reply, for at most `tools.maxRounds` rounds. Task tools return a taskId at once.
- Every result becomes a `tool` event. One that was not handed to its own reply gets a turn of its own, without
  interrupting, unless she has already seen it. Each result reaches her once.
- Interrupting her speech does not cancel a tool. `cancelTask` does.

## Expression
- Cues are `[ACT:name]` and `[DELAY:seconds]`. Names come from the persona. Bad cues are removed, never spoken.
- A cue belongs to the words after it. A segment, meaning a sentence with its cues, is released or blocked whole.
- The gate blocks stale generations and `blockedTerms`. `rewrites` replace wording first; the cues are bound again to
  the new sentence and the result is checked again. It is a simple word filter, not content moderation.

## Speech
- Playback runs on AIRI's `@proj-airi/pipelines-audio`, with our segmenter, release gate, time limits and receipts
  plugged into it. AIRI's own markers are accepted too: `<|DELAY n|>` as a delay, and `<|ACT {...}|>` when its
  emotion name is one of the persona's acts.
- Each segment gets exactly one final receipt. `rejected`: nobody heard any of it. `started` is always followed by
  `finished` or `interrupted`. A cue never comes before the `started` receipt of its segment.
- Nothing waits forever: synthesis has a time limit, playback may overrun its audio only by a grace period, and if the
  next sentence is not ready `maxGapMs` after the last one ended the rest of that reply is dropped.
- Her record of what she said comes only from receipts. After an interruption the next prompt contains the part that
  was heard, estimated from playing time and marked as estimated in the event. Memory only uses finished sentences.

## Stage and voice
- The stage is a page in AIRI's web app. The runtime sends it clips, captions and acts over one stream, and the page
  reports when each clip has ended. Audio plays in the page, as v3.2 draws it, so the browser's echo cancellation can
  keep her voice out of the microphone.
- Only the page at `stage.origin` may use the stage routes, and one page at a time: a newer page replaces the older
  one, which stands down. Without a page nothing is played, and the sentence is reported as not heard.
- An act is shown as a Live2D pose through AIRI's motion control, and as an AIRI emotion motion when the model has
  one. `stage.acts` says how each act looks. The mouth follows the loudness of what is playing. The pose is held
  until `stage.settleMs` after the last sentence.
- The page detects speech with AIRI's detector. The start of speech is reported at once and interrupts her; the
  whole utterance is then sent for recognition. No text means the speech is dropped as `speech_aborted`.
- The voice service is a plain HTTP server: `/tts` takes the `tts_request` contract and returns WAV, `/asr` takes WAV
  and returns text. FunASR runs behind its own speech detector, so silence and noise give no text.
- **Choice:** recognition works on whole utterances. There are no partial transcripts yet, and the engine reports no
  confidence, so recognized text always has confidence 1.
- How much of an interrupted sentence was heard is measured on the runtime's clock, from the play message to the
  stop. The page does not report its own position yet.

## Agent
- One agent, and it is AIRI's: `@proj-airi/core-agent` owns the conversation and the tool rounds, as v3.2 draws it.
  Our code reaches it only through its ports: the session port gives it the history, the context port gives it the
  changing part of the prompt, the tools are our scheduler's tools, and its token hooks feed our segmenter.
- The prompt has a stable part (baseline, confirmed facts, cue rule, persona examples) and a changing part (memory,
  tool results, a short reminder). AIRI appends the changing part to the last user message as a `[Context]` list,
  so the stable part can be cached. AIRI also puts the time in front of every user message.
- Her history is never AIRI's draft of the reply. It is rebuilt from playback receipts for every request.
- AIRI segments text asynchronously, so a reply is reported as finished to the director only after its last
  sentence has reached the speech queue.
- **Choice:** cloud and local models share the OpenAI-compatible protocol, through xsAI. AIRI caps a reply at 10
  model steps; our `tools.maxRounds` decides from which round a tool call is no longer awaited.

## Memory
- One committer writes, enforced by a lock file. A proposal names the versions it was based on. If any changed, all of
  it is refused. A malformed proposal is refused with a reason.
- Every record needs logged, non-simulated evidence, and cannot be more visible than that evidence.
- Evidence is weighed by its source. Her own output proves nothing but an episode. Input from viewers alone caps a
  belief at confidence 0.5 and cannot support a tendency.
- A tendency needs two separate events, stays inside its range, and moves by at most its step per commit. Its
  baseline, range and step are fixed when it is created.
- A belief can supersede another. You can retract a belief directly with a correction; nobody else can. Every change
  is kept in `state_changes` with the reason.
- The prompt gets a snapshot chosen for the scene, limited to the audience, with room kept for open commitments. A
  commit or a correction refreshes it.
- The background pass files quiet stretches of the event log as episodes, once each, and yields while she is busy.
- **Choice:** episodes and relationship observations are append-only; the other tables can be updated.
- Nothing in memory can change the persona. Tendencies sit beside it. Persona files go straight to the prompt.
- An older database is upgraded when it is opened.

## Game
- The user always wins. Pause, take over and stop abort input at once, and an action proposed before them is never
  executed after them. Handing back leaves her paused until you resume. The game service has its own control
  endpoint, so this does not depend on the core.
- **Choice:** planning lives in the game service. The agent gives a goal through the `play_game` tool and gets a
  result; it is not asked for each action. The strategy is one replaceable class.
- An action carries an id and the frame it was planned on. An id runs at most once, a plan for an old frame is
  discarded, and two steps never overlap. Each action reports requested, accepted, executed, then verified or failed.
- Old or unsure observations are not acted on. Repeated failed checks, or any adapter error, stop her.
- A task plans again after every action until the strategy says it is done.

## Not decided here
- The default time limits. They are guesses until there are real recordings.

# Kept from the old `priestess` folder

That folder is unchanged. Kept: the wording traits that fit her, the chat length limits (2 to 200), Arknights as the
game, and most of `.gitignore`. Not kept: the streamer persona and biography, GPT-SoVITS, Llama 2, the keyword rules,
the empty package layout and the Unsloth cache.
