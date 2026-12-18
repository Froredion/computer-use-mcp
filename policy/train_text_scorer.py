"""Fine-tune a small cross-encoder to pick the right candidate from an instruction (text only).

  python policy/train_text_scorer.py labelled.jsonl OUT_DIR [--base cross-encoder/ms-marco-MiniLM-L-6-v2]
      [--epochs 4] [--device mps]

Trains on the train split's trusted examples (verified strong or weak), with a listwise loss: for
each step, a softmax over all of its candidates' scores, and cross-entropy on the one that was
used. Reports top-1 on the val split after each epoch and keeps the best. Needs torch and
transformers (keep the venv and HF_HOME on the external drive).
"""
import argparse
import json
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cu_policy.evaluate import report, run, usable  # noqa: E402

MAX_CANDIDATES = 40


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("examples")
    ap.add_argument("out")
    ap.add_argument("--base", default="cross-encoder/ms-marco-MiniLM-L-6-v2")
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--lr", type=float, default=3e-5)
    ap.add_argument("--device", default=None)
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()

    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer
    from cu_policy.scorers import CrossEncoderScorer

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    device = args.device or ("mps" if torch.backends.mps.is_available() else "cpu")
    with open(args.examples, encoding="utf-8") as f:
        examples = [json.loads(line) for line in f if line.strip()]
    train = [e for e in examples if e["split"] == "train" and usable(e)]
    val = [e for e in examples if e["split"] == "val"]
    if not train:
        sys.exit("no usable training examples (they need an instruction and a verified action on a candidate)")
    print(f"train {len(train)} steps, val {sum(usable(e) for e in val)} steps, device {device}", file=sys.stderr)

    tok = AutoTokenizer.from_pretrained(args.base)
    model = AutoModelForSequenceClassification.from_pretrained(args.base, num_labels=1).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)

    def batch_of(e):
        # Keep the target and a random sample of the others, so long lists fit
        target = e["action"]["cand"]
        others = [i for i in range(len(e["candidates"])) if i != target]
        random.shuffle(others)
        keep = [target] + others[:MAX_CANDIDATES - 1]
        random.shuffle(keep)
        texts = [e["candidates"][i]["text"] for i in keep]
        enc = tok([e["instruction"]] * len(texts), texts, padding=True, truncation=True, max_length=96,
                  return_tensors="pt").to(device)
        return enc, keep.index(target)

    best = None
    os.makedirs(args.out, exist_ok=True)
    for epoch in range(1, args.epochs + 1):
        model.train()
        random.shuffle(train)
        total = 0.0
        for e in train:
            enc, target = batch_of(e)
            logits = model(**enc).logits.squeeze(-1)
            loss = torch.nn.functional.cross_entropy(logits.unsqueeze(0), torch.tensor([target], device=device))
            opt.zero_grad()
            loss.backward()
            opt.step()
            total += float(loss)
        model.eval()
        tmp = os.path.join(args.out, "candidate")
        model.save_pretrained(tmp)
        tok.save_pretrained(tmp)
        val_report = report(run(CrossEncoderScorer(tmp, device), val)) if val else {"steps": 0}
        top1 = val_report.get("top1", 0)
        print(f"epoch {epoch}: loss {total / len(train):.3f}, val top-1 {top1} ({val_report['steps']} steps)", file=sys.stderr)
        if best is None or top1 >= best:
            best = top1
            model.save_pretrained(args.out)
            tok.save_pretrained(args.out)
            with open(os.path.join(args.out, "training.json"), "w") as f:
                json.dump({"base": args.base, "epoch": epoch, "train_steps": len(train), "val": val_report}, f, indent=1)
    print(json.dumps({"best_val_top1": best, "saved": args.out}))


if __name__ == "__main__":
    main()
