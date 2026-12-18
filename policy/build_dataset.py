"""Build policy training examples from computer-use-mcp traces.

  python3 policy/build_dataset.py TRACE_DIR OUT.jsonl [--test-app "Roblox Studio" ...]

Writes one JSON example per line (see cu_policy/dataset.py) and prints a summary. Images stay in
TRACE_DIR; examples point to them by relative path. Standard library only.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cu_policy.dataset import build, summary  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("trace_dir")
    ap.add_argument("out")
    ap.add_argument("--test-app", action="append", default=[], help="hold this app out entirely (repeatable)")
    args = ap.parse_args()
    examples = build(args.trace_dir, args.test_app)
    with open(args.out, "w", encoding="utf-8") as f:
        for e in examples:
            f.write(json.dumps(e) + "\n")
    print(json.dumps(summary(examples), indent=1))


if __name__ == "__main__":
    main()
