# Work benchmark

Real jobs, not toy ones: each task takes an agent 20–60 GUI actions, starts from a fixed state,
and ends with a scripted check of the *result* (the file it produced), scored item by item. It
measures where the time goes, so a faster executor (saved workflows, the small action policy in
`docs/action-policy-plan.md`) shows up as less time spent in Claude.

```sh
npm run build
node bench/work/run.mjs [--reps 3] [--only A1] [--model claude-sonnet-5-5] [--conditions cold,warm] \
    [--trace-dir /Volumes/KINGSTON/datasets/cu-traces] [--out DIR]
```

Each run is a fresh headless Claude Code session (`claude -p`) with only this server connected,
`app_script` turned off (GUI only), and a $5 budget. `cold` starts with empty memory; `warm` reuses
what the cold run of the same rep left (saved scripts, notes). `--trace-dir` records traces for
training the action policy.

Per run (`results.jsonl` in `--out`): pass, score (items right / items), wall time, **Claude time**
(between tool calls: thinking and writing calls) and **tool time** (actions on screen), calls,
screenshots, `run_script` calls, cost, and the checker's list of what was wrong.

It drives the screen and quits the task's apps between runs, so it won't start while one of them
is open. Setup and checks use files and `open` only, never AppleScript (a headless session can't
answer macOS's Automation prompts).

## Tasks

| Id | Job | Apps | Checked |
| --- | --- | --- | --- |
| A1-ledger | Enter a 12-line bank statement into a ledger, categorise each line by rules, add a Total row, export CSV | Safari, Numbers | every row's date, description, category and amount, and the total (13 points) |
| A2-vendors | Add 3 vendors in an admin web form (text fields, selects, radios, checkboxes), then edit an existing one | Safari | every field of each new vendor, each edited field, and that nothing else changed (43 points) |

A2's admin is a small local server (`vendors.mjs`, port 47811) started by the task's setup and
stopped after its check; it keeps the vendors in `~/cu-bench-work/vendors.json`, which the check
reads. Unlike Numbers' table cells, every control on that form is labelled in the accessibility
tree, so it's the task where the small action policy should take over most single steps.

Next: Windows versions (Edge and Excel), and a longer job that mixes apps.
