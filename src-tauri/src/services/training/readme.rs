//! The README an export writes beside its dataset: what's in it, the format,
//! and how to fine-tune Gemma 4 on it and run the result in Fabricator. In
//! English, like everything Fabricator writes for other people to read.

use super::export::Report;

/// What a skip reason means, for the README.
fn reason_text(reason: &str) -> &'static str {
  match reason {
    "notTeacher" => "answered by a model you didn't pick as a teacher",
    "notFinished" => "didn't finish (an error, a stop or the time limit)",
    "ratedBad" => "rated bad",
    "notRatedGood" => "not rated good (only turns rated good were exported)",
    "workIq" => "used Work IQ, so it holds Microsoft 365 data",
    "images" => "the model saw an image, which a text example can't carry",
    "unreadable" => "its recording couldn't be read",
    "noTools" => "recorded without the tools it was offered, and no recorded turn had them all",
    "studentTools" => "called tools the student isn't offered",
    "empty" => "had no answer to learn from",
    "tooLong" => "longer than the longest example allowed",
    _ => "other",
  }
}

fn history_text(mode: &str) -> &'static str {
  match mode {
    "none" => "left out: each example holds only its own turn",
    "full" => "in full, as the model saw it since the chat last compacted, not trained on",
    _ => "in brief (each earlier request and its final reply), not trained on",
  }
}

/// The training script the README gives, for a dataset in this folder.
/// `{THINKING}` becomes whether the dataset has the teacher's reasoning.
const TRAIN_SCRIPT: &str = r#"# train.py: LoRA fine-tune of Gemma 4 on this dataset with Unsloth.
# pip install unsloth datasets
import json
import os
import unsloth  # before transformers
from unsloth import FastModel
from datasets import Dataset
from transformers import DataCollatorForSeq2Seq, Trainer, TrainingArguments

BASE = "google/gemma-4-E4B-it"  # pick the size your GPU fits
MAX_LEN = 65536                 # longer examples are cut here; the prompt alone is ~30K
THINKING = {THINKING}           # the examples carry the teacher's reasoning

model, tok = FastModel.from_pretrained(BASE, max_seq_length=MAX_LEN, load_in_4bit=True)
tok = getattr(tok, "tokenizer", tok)  # a processor carries its tokenizer
model = FastModel.get_peft_model(model, r=16, lora_alpha=32, lora_dropout=0.0)

def render(msgs, tools, gen=False):
    # preserve_thinking keeps the thoughts before each tool call, as Gemma's guide asks.
    return tok.apply_chat_template(msgs, tools=tools or None, tokenize=False, add_generation_prompt=gen,
                                   enable_thinking=THINKING, preserve_thinking=THINKING)

def features(ex):
    # Learn only from the turn's own answers: not the prompt, the tool results,
    # or the earlier turns (their answers carry "weight": 0).
    msgs, tools = ex["messages"], ex["tools"]
    full = render(msgs, tools)
    spans = []
    for i, m in enumerate(msgs):
        if m["role"] != "assistant" or m.get("weight", 1) == 0:
            continue
        start = len(os.path.commonprefix([render(msgs[:i], tools, gen=True), full]))
        end = len(os.path.commonprefix([render(msgs[: i + 1], tools), full]))
        if end > start:
            spans.append((start, end))
    enc = tok(full, add_special_tokens=False, return_offsets_mapping=True, truncation=True, max_length=MAX_LEN)
    labels = [t if any(s <= a < e for s, e in spans) else -100
              for t, (a, _) in zip(enc["input_ids"], enc["offset_mapping"])]
    return {"input_ids": enc["input_ids"], "attention_mask": enc["attention_mask"], "labels": labels}

def load(name):
    # Read the lines as JSON: tool arguments and schemas differ too much for a table schema.
    with open(name, encoding="utf-8") as f:
        rows = [features(json.loads(line)) for line in f if line.strip()]
    return Dataset.from_list(rows) if rows else None

train, evals = load("train.jsonl"), load("eval.jsonl")

trainer = Trainer(
    model=model,
    train_dataset=train,
    eval_dataset=evals,
    data_collator=DataCollatorForSeq2Seq(tok, padding=True, label_pad_token_id=-100),
    args=TrainingArguments(
        output_dir="out",
        per_device_train_batch_size=1,
        gradient_accumulation_steps=8,
        num_train_epochs=2,
        learning_rate=1e-4,
        warmup_ratio=0.05,
        logging_steps=5,
        eval_strategy="epoch" if evals else "no",
        bf16=True,
        report_to="none",
    ),
)
trainer.train()

# Merge the adapter and write a 4-bit GGUF for Ollama.
model.save_pretrained_gguf("gemma4-fabricator", tok, quantization_method="q4_k_m")
"#;

/// A count with its thousands grouped, as the README shows it: `20,321`.
fn grouped(n: u64) -> String {
  let digits = n.to_string();
  let mut out = String::new();
  for (i, c) in digits.chars().enumerate() {
    if i > 0 && (digits.len() - i) % 3 == 0 {
      out.push(',');
    }
    out.push(c);
  }
  out
}

/// The README for an export.
pub fn render(r: &Report) -> String {
  let mut out = String::new();
  out.push_str("# Fabricator training data\n\n");
  out.push_str(
    "Chat turns recorded in Fabricator's Build chat, exported as examples to fine-tune a smaller model on the \
     work of stronger ones. Each example is one turn: your message and everything the model did for it, its \
     replies, tool calls and the tools' results.\n\n",
  );
  out.push_str("| | |\n| --- | --- |\n");
  out.push_str(&format!("| Exported | {} by Fabricator {} |\n", r.created_at, r.app_version));
  out.push_str(&format!("| Examples | {} in `train.jsonl`, {} in `eval.jsonl` ({}% of chats held out) |\n", r.train, r.eval, r.eval_percent));
  out.push_str(&format!("| Size | about {} tokens; the longest example about {} |\n", grouped(r.tokens), grouped(r.longest)));
  out.push_str(&format!("| Rated good | {} |\n", r.good));
  match &r.student {
    Some(student) => out.push_str(&format!(
      "| Student | `{student}`{} |\n",
      if r.student_tools_checked {
        ": examples that call tools it isn't offered were left out"
      } else {
        " (its tools weren't known, so examples weren't checked against them)"
      }
    )),
    None => out.push_str("| Student | none picked: the system prompt doesn't name a model |\n"),
  }
  out.push_str(&format!("| Reasoning | {} |\n", if r.reasoning { "the teacher's reasoning summaries, as `reasoning_content`" } else { "left out" }));
  out.push_str(&format!("| Earlier messages | {} |\n", history_text(&r.history)));
  out.push_str(&format!("| Masking | {} |\n", if r.masked { "secrets, email addresses and your home folder masked" } else { "none: the examples are as recorded" }));
  out.push('\n');

  if !r.teachers.is_empty() {
    out.push_str("## Teachers\n\n| Model | Examples |\n| --- | --- |\n");
    for (model, count) in &r.teachers {
      out.push_str(&format!("| `{model}` | {count} |\n"));
    }
    out.push('\n');
  }
  if !r.skipped.is_empty() {
    out.push_str("## Turns left out\n\n| Why | Turns |\n| --- | --- |\n");
    for (reason, count) in &r.skipped {
      out.push_str(&format!("| {} | {count} |\n", reason_text(reason)));
    }
    out.push('\n');
  }

  out.push_str(
    "## Files\n\n\
     - `train.jsonl` and `eval.jsonl`: one example per line, `{\"messages\": [...], \"tools\": [...]}`. Every turn of \
     a chat is in the same file.\n\
     - `metadata.jsonl`: for each example, in the order of the two files, where it came from: its turn, project, \
     models, outcome, rating, estimated tokens, the tools it called, and what about it is approximate.\n\
     - `stats.json`: the figures above.\n\n",
  );

  out.push_str(
    "## Format\n\n\
     The messages are in the chat format Hugging Face chat templates (including Gemma 4's), TRL, Unsloth and \
     Axolotl read:\n\n\
     - `system`: the system prompt the turn ran with. The model it named is the student, or none.\n\
     - `user`: your messages as the model saw them, with Fabricator's notes. Context Copilot added, such as a \
     skill's instructions, is a `user` message too.\n\
     - `assistant`: the model's replies, with `tool_calls` (`{\"id\", \"type\": \"function\", \"function\": {\"name\", \
     \"arguments\"}}`, arguments as objects) and, when included, `reasoning_content`.\n\
     - `tool`: each tool's result (`tool_call_id`, `name`, `content`).\n\
     - `tools`: the tools the model was offered, as JSON Schema function definitions.\n\n\
     Earlier turns of the chat come before the turn as context. Their answers carry `\"weight\": 0`: read them, \
     but don't train on them.\n\n\
     Estimated tokens count about 4 characters a token. Train only on the turn's own `assistant` messages: \
     training on the system prompt, the tool results or the earlier turns teaches the model to repeat them. Gemma's \
     guide calls this completion-only loss masking.\n\n",
  );

  out.push_str("## Fine-tune Gemma 4\n\n");
  out.push_str(
    "This LoRA recipe uses [Unsloth](https://unsloth.ai) on one NVIDIA GPU: the smaller Gemma 4 models (E2B, \
     E4B) in 4-bit on a single workstation GPU, the 26B and 31B models on a large one. Fabricator's system prompt \
     and tool definitions alone are about 30K tokens, so examples are long and need memory. An example longer \
     than `MAX_LEN` is cut there and keeps only its first answers. See Gemma's own guides on \
     [dataset formatting](https://gemma.ai/tuning/datasets-formatting/) and \
     [Unsloth](https://gemma.ai/tuning/unsloth/) for more.\n\n",
  );
  out.push_str("Run it in this folder:\n\n```python\n");
  out.push_str(&TRAIN_SCRIPT.replace("{THINKING}", if r.reasoning { "True" } else { "False" }));
  out.push_str("```\n\n");
  out.push_str(
    "Before a long run, check a few examples: print `tok.decode` of the tokens whose label isn't `-100`, and you \
     should see only the model's replies and tool calls.\n\n",
  );

  out.push_str(
    "## Run it in Fabricator\n\n\
     1. Install [Ollama](https://ollama.com) and pull the stock model: `ollama pull gemma4`.\n\
     2. Save its Modelfile, which has Gemma 4's chat template and tool calling: \
     `ollama show gemma4 --modelfile > Modelfile`.\n\
     3. In `Modelfile`, change the `FROM` line to the GGUF file the script wrote in `gemma4-fabricator`.\n\
     4. Create the model: `ollama create gemma4-fabricator -f Modelfile`.\n\
     5. Give it room for Fabricator's agent: its prompt and tools are about 30K tokens before your chat starts. \
     In Ollama's settings, set **Context length** to 64K tokens or more.\n\
     6. In Fabricator, open **Settings**, then **Model providers**. Refresh Ollama's models and show \
     `gemma4-fabricator`, then pick it in a chat's model picker.\n\n\
     Keep **Collect training data** on while you try it: its turns are recorded too, and rating them shows how it \
     compares with its teacher in **Training data**.\n\n",
  );

  out.push_str(
    "## Caveats\n\n\
     - The examples are rebuilt from the chat's saved events. They're close to what the model saw but not byte \
     for byte: where Copilot added context, where it compacted a long chat, and images. `metadata.jsonl` says \
     which examples are approximate.\n\
     - Masking finds secrets by their patterns. It can't promise to find every secret, so read the data before \
     you share it.\n\
     - Model providers' terms can limit using a model's output to train another model. You're responsible for \
     following the terms of the models and services you used.\n",
  );
  out
}
