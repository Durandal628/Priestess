"""Teach a Qwen3.5 model to talk like her, then save one merged model.

python training/train.py --data training/work --out her-model [--base Qwen/Qwen3.5-4B] [--epochs 3]

Needs a GPU with about 16 GB of memory for the 4B model. Only her reply is learned; the prompt is context.
"""
import argparse
import json
import random
from pathlib import Path

import torch
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer, Trainer, TrainingArguments


def encode(tokenizer, row, max_tokens):
    prompt = tokenizer.apply_chat_template(
        row["prompt"], tools=row["tools"], tokenize=False, add_generation_prompt=True, enable_thinking=False)
    start = tokenizer(prompt, add_special_tokens=False)["input_ids"]
    reply = tokenizer(row["completion"] + "<|im_end|>\n", add_special_tokens=False)["input_ids"]
    if len(start) + len(reply) > max_tokens:
        raise SystemExit(f"{row['id']} is {len(start) + len(reply)} tokens; raise --max-tokens")
    return {"input_ids": start + reply, "labels": [-100] * len(start) + reply}


def load(tokenizer, path, max_tokens):
    with open(path, encoding="utf-8") as lines:
        return [encode(tokenizer, json.loads(line), max_tokens) for line in lines if line.strip()]


def collate(pad):
    def run(rows):
        width = max(len(r["input_ids"]) for r in rows)
        fill = lambda key, value: torch.tensor([r[key] + [value] * (width - len(r[key])) for r in rows])
        mask = torch.tensor([[1] * len(r["input_ids"]) + [0] * (width - len(r["input_ids"])) for r in rows])
        return {"input_ids": fill("input_ids", pad), "labels": fill("labels", -100), "attention_mask": mask}
    return run


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--base", default="Qwen/Qwen3.5-4B")
    parser.add_argument("--epochs", type=float, default=3)
    parser.add_argument("--rate", type=float, default=1e-4)
    parser.add_argument("--rank", type=int, default=16)
    parser.add_argument("--batch", type=int, default=1)
    parser.add_argument("--accumulate", type=int, default=8)
    parser.add_argument("--max-tokens", type=int, default=2048)
    args = parser.parse_args()

    random.seed(0)
    torch.manual_seed(0)
    gpu = torch.cuda.is_available()
    tokenizer = AutoTokenizer.from_pretrained(args.base)
    train = load(tokenizer, args.data / "train.jsonl", args.max_tokens)
    valid = load(tokenizer, args.data / "valid.jsonl", args.max_tokens)
    if not train or not valid:
        raise SystemExit("run node training/build.ts first: train.jsonl and valid.jsonl must both have lines")

    dtype = torch.bfloat16 if gpu else torch.float32
    model = AutoModelForCausalLM.from_pretrained(args.base, dtype=dtype, device_map={"": 0} if gpu else None)
    model.config.use_cache = False
    model = get_peft_model(model, LoraConfig(
        r=args.rank, lora_alpha=args.rank, lora_dropout=0.05, target_modules="all-linear", task_type="CAUSAL_LM"))
    model.enable_input_require_grads()
    model.print_trainable_parameters()

    trainer = Trainer(
        model=model,
        args=TrainingArguments(
            output_dir=str(args.out) + "-steps", num_train_epochs=args.epochs, learning_rate=args.rate,
            per_device_train_batch_size=args.batch, per_device_eval_batch_size=args.batch,
            gradient_accumulation_steps=args.accumulate, gradient_checkpointing=True,
            warmup_steps=5, lr_scheduler_type="cosine", weight_decay=0.01, bf16=gpu,
            eval_strategy="epoch", save_strategy="epoch", save_total_limit=1, load_best_model_at_end=True,
            metric_for_best_model="eval_loss", logging_steps=5, remove_unused_columns=False, report_to="none", seed=0),
        train_dataset=train, eval_dataset=valid,
        data_collator=collate(tokenizer.pad_token_id or tokenizer.eos_token_id))
    print("before training:", trainer.evaluate()["eval_loss"])
    trainer.train()
    print("best held-out loss:", trainer.state.best_metric)

    model = trainer.model.merge_and_unload()
    model.config.use_cache = True
    model.save_pretrained(args.out)
    tokenizer.save_pretrained(args.out)
    print("saved", args.out)


if __name__ == "__main__":
    main()
