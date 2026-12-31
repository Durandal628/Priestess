# Her own model

An open model (Qwen3.5 4B) learns how she talks from examples you chose. The cloud model only proposes; you decide what
sounds like her. The result runs on your computer and replaces the cloud model in `config/local.json`.

Every example here is newly written. Keep it so: do not paste the game's script into the data.

## 1. Collect: on your computer

Uses the key in `.env`. Replace `node` with the full path of the portable Node if yours is older than 24.

```bash
node training/generate.ts        # 9 kinds of moments, about 12 prompts each, 4 replies to each
node training/review.ts          # open http://127.0.0.1:8787 and choose; keys 1-4 pick, 0 means none
node training/build.ts           # writes train.jsonl, valid.jsonl and pairs.jsonl
```

Run the three again until `build.ts` counts 300 or more. Choices are saved one at a time, so stop whenever you like.
Everything lands in `training/work/`, which git ignores: **back it up, your choices are the valuable part.**

- `seeds.jsonl`: written by hand, each with a reply that is hers, one that is not, and why. The cloud model sees a few
  of them with every request. Editing these changes everything after them.
- `scenarios.json`: the kinds of moments, and the first things people say in each.
- `pairs.jsonl`: your choice beside what you passed over. Not used yet; it is there for preference training (DPO) later.

## 2. Train: on a rented or free cloud GPU

These steps are for the 4B model, and have been run end to end only with a tiny stand-in on a CPU. A 3070 Laptop has 8 GB. The 4B model needs about 10 GB to train at 16 bits, and
[Unsloth advises against 4-bit training for Qwen3.5](https://unsloth.ai/docs/models/qwen3.5/fine-tune), so training
happens on a card with 16 GB or more. Copy `train.py`, `requirements.txt` and `work/` there:

```bash
pip install -r requirements.txt
python train.py --data work --out priestess
git clone --depth 1 https://github.com/ggml-org/llama.cpp
pip install -r llama.cpp/requirements.txt
python llama.cpp/convert_hf_to_gguf.py priestess --no-mtp --outfile priestess-f16.gguf --outtype f16
cmake -B llama.cpp/build llama.cpp && cmake --build llama.cpp/build -j --target llama-quantize
llama.cpp/build/bin/llama-quantize priestess-f16.gguf priestess-q4_k_m.gguf Q4_K_M
```

`--no-mtp` is needed: the saved model has no speculative decoding head, and the converter looks for one otherwise.
Watch the held-out loss. If it rises while the training loss falls, she is memorising: use fewer epochs or more examples.

## 3. Run: on your computer

With a [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) build for Windows, and the model on an internal drive:

```bash
llama-server -m priestess-q4_k_m.gguf --alias priestess --jinja -ngl 99 -c 8192 --port 8080
node core/src/main.ts chat --config config/local.json
```

To hear the untrained model first, use `-hf unsloth/Qwen3.5-4B-GGUF:Q4_K_M` in place of `-m priestess-q4_k_m.gguf`.
`config/local.json` changes the mind only; her voice still comes from Alibaba Cloud.
