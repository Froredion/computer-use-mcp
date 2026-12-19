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

## Conditions

- `plain` (run.mjs): this server with `COMPUTER_USE_MCP_PLAIN=1`: only the basic actions, each returning a screenshot,
  no instructions or memory. An imitation of ordinary computer use inside Claude Code.
- `cold` / `warm` (run.mjs): every feature, starting from empty memory or from what the cold run left.
- `official` (official.mjs): Anthropic's computer use tool (`computer_toolset_20260801`) in a plain Messages API loop
  written to the docs' rules, with actions carried out by this server's basic actions. Needs API credentials
  (`ant auth login` or `ANTHROPIC_API_KEY`) and `--sdk-dir` pointing at a folder with `@anthropic-ai/sdk` installed.

## Results

2026-12-19, Sonnet 5.5, 3 runs each, plain and cold interleaved, all 12 passed:

| Task | Condition | Time | Claude | Tools | Calls | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| A1-ledger | plain | 79 s (48–127) | 42 s | 37 s | 36 | $0.40 |
| A1-ledger | cold | 64 s (58–71) | 42 s | 22 s | 43 | $0.25 |
| A2-vendors | plain | 71 s (67–75) | 30 s | 40 s | 46 | $0.45 |
| A2-vendors | cold | 55 s (51–62) | 24 s | 31 s | 31 | $0.17 |
