# Persona versions

Each folder is one version. **To change her, copy the folder, edit the copy, update `version` in its
`persona.json`, and point `persona.version` in `packages/priestess-airi-adapter/config/runtime.json` at it.** Do not edit a version that has
been used, so past behaviour stays explainable. No code writes here, and memory has no operation that can.

- `baseline.md`: who she is and how she speaks. Goes into every prompt.
- `persona.json`: allowed act names, facts, and example exchanges.

A fact reaches the prompt only when `confirmed = true`. Facts in v1 marked `false` were drafted from general
knowledge of the game and need your check against the story. All example lines are newly written, not quotes.

| Version | Change |
|---|---|
| v1 | First draft. Kept from the old project: restrained, literate wording, questions left open, no false promises, no forced cuteness. Dropped: the streamer identity and biography. |
