"""Score a text scorer on labelled policy examples (the held-out split by default).

  python3 policy/evaluate.py labelled.jsonl                         # lexical baseline, standard library
  python policy/evaluate.py labelled.jsonl --model DIR [--split val]  # a cross-encoder (needs torch)

Prints top-1/top-3 accuracy and, for target accuracies, the escalation threshold and the share of
steps the policy would handle without Claude.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cu_policy.evaluate import TRUSTED, report, run  # noqa: E402
from cu_policy.scorers import CrossEncoderScorer, LexicalScorer  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("examples")
    ap.add_argument("--model", help="cross-encoder directory (default: the lexical baseline)")
    ap.add_argument("--split", default="test", help="train, val, test or all")
    ap.add_argument("--include-unverified", action="store_true", help="also score steps nothing confirmed")
    args = ap.parse_args()
    with open(args.examples, encoding="utf-8") as f:
        examples = [json.loads(line) for line in f if line.strip()]
    if args.split != "all":
        examples = [e for e in examples if e["split"] == args.split]
    scorer = CrossEncoderScorer(args.model) if args.model else LexicalScorer()
    trusted = TRUSTED + ("none",) if args.include_unverified else TRUSTED
    print(json.dumps({"scorer": scorer.name, "split": args.split, **report(run(scorer, examples, trusted))}, indent=1))


if __name__ == "__main__":
    main()
