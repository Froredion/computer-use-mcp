"""Add hindsight subgoals to policy examples with Claude (text only, no screenshots).

  pip install anthropic          # in a venv on the external drive
  ant auth login                 # or set ANTHROPIC_API_KEY
  python policy/label_subgoals.py examples.jsonl labelled.jsonl [--dry-run] [--limit N]

--dry-run prints the first request instead of sending anything. Examples already labelled in OUT
are skipped, so an interrupted run can be resumed.
"""
import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from cu_policy.label import MODEL, episode_prompt, episodes, label_episode, apply_labels  # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("examples")
    ap.add_argument("out")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--limit", type=int, help="label at most this many episodes")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    with open(args.examples, encoding="utf-8") as f:
        examples = [json.loads(line) for line in f if line.strip()]
    done = set()
    if os.path.exists(args.out):
        with open(args.out, encoding="utf-8") as f:
            done = {json.loads(line)["id"] for line in f if line.strip()}
    # Steps run through run_subgoal already name their subgoal: copy them through unlabelled
    named = [e for e in examples if e.get("subgoal") and e["id"] not in done]
    if named and not args.dry_run:
        with open(args.out, "a", encoding="utf-8") as out:
            for e in named:
                out.write(json.dumps(e) + "\n")
        done |= {e["id"] for e in named}
    todo = [ep for ep in episodes([e for e in examples if not e.get("subgoal")])
            if not all(e["id"] in done for e in ep)]
    if args.limit:
        todo = todo[:args.limit]
    print(f"{len(todo)} episodes to label ({sum(len(ep) for ep in todo)} steps)", file=sys.stderr)
    if args.dry_run:
        if todo:
            print(episode_prompt(todo[0]))
        return

    import anthropic
    client = anthropic.Anthropic()
    with open(args.out, "a", encoding="utf-8") as out:
        for i, ep in enumerate(todo, 1):
            try:
                labels = label_episode(client, ep, args.model)
            except (anthropic.APIError, RuntimeError, ValueError) as error:
                print(f"episode {i}/{len(todo)} ({ep[0]['id']}): skipped, {error}", file=sys.stderr)
                continue
            labelled = apply_labels(ep, labels)
            for e in ep:
                if e["id"] not in done:
                    out.write(json.dumps(e) + "\n")
            out.flush()
            print(f"episode {i}/{len(todo)}: {labelled}/{len(ep)} steps labelled", file=sys.stderr)


if __name__ == "__main__":
    main()
