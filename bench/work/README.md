# Work benchmark

Real jobs, not toy ones: each task takes an agent 20–60 GUI actions, starts from a fixed state,
and ends with a scripted check of the *result* (the file it produced), scored item by item. It
measures where the time goes, so a faster executor (saved workflows, the small action policy in
`docs/action-policy-plan.md`) shows up as less time spent in Claude.

The tasks are ours, so a pass here says the server does these jobs, not how capable it is in
general. A public suite such as OSWorld would; see
[What these benchmarks don't show](../../README.md#what-these-benchmarks-dont-show).

```sh
npm run build
node bench/work/run.mjs [--reps 3] [--only A1] [--model claude-sonnet-5-5] [--conditions cold,warm] \
    [--trace-dir TRACE_DIR] [--out DIR]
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
| A3-helpdesk | Go through 30 support tickets over 3 pages and close or escalate each by two rules, leaving the rest | Safari | every ticket's final status (30 points) |

A2's admin is a small local server (`vendors.mjs`, port 47811) started by the task's setup and
stopped after its check; it keeps the vendors in `~/cu-bench-work/vendors.json`, which the check
reads. Unlike Numbers' table cells, every control on that form is labelled in the accessibility
tree, so it's the task where the small action policy should take over most single steps.

A3's helpdesk (`helpdesk.mjs`, port 47812) is the repetitive one: the same small decision 30 times,
with near misses (a refund ticket only 7 days old, "Refurbished", a Pending Enterprise ticket, an
Enterprise refund too young to close that must be escalated). Each row's buttons are labelled
"Close T-1041" and so on. It's there to show whether an agent scripts repetitive work.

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

### Change reports (`COMPUTER_USE_MCP_CHANGES=1`)

Clicks, keys and typing can return what changed in the window's outline (src/utils/axDiff.ts, the idea
from Hybrid Computer Use, arXiv 2610.41432). Cold, 3 runs each, all passed:

| Task | Run | Reports | Time (mean, range) | Calls | Screenshots | Cost |
| --- | --- | --- | --- | --- | --- | --- |
| A1-ledger | 7 | none | 64 s (58–71) | 43 | 7.3 | $0.25 |
| A1-ledger | 8 | made, not seen | 119 s (63–184) | 64 | 6.0 | $0.34 |
| A1-ledger | 9 | seen | 109 s (69–158) | 62 | 3.7 | $0.35 |
| A2-vendors | 7 | none | 55 s (51–62) | 31 | 2.3 | $0.17 |
| A2-vendors | 8 | made, not seen | 58 s (55–64) | 20 | 2.7 | $0.13 |
| A2-vendors | 9 | seen | 54 s (53–55) | 21 | 6.0 | $0.15 |

Run 8 added the reports as an extra content block, which Claude Code drops because it shows a
result's structuredContent instead, so only their cost was measured; run 9 has them in both.
Making one costs two tree reads, about 0.3–0.5 s per action (Numbers: a click went from 110 ms
to about 540 ms). Seeing them changed nothing measurable: A2 is the same as run 8, and A1's spread
comes from Claude struggling with Numbers' date cells, which the reports don't help with (its table
cells aren't in the accessibility tree). So they are off unless `COMPUTER_USE_MCP_CHANGES=1`.

### Official computer use (Claude desktop app)

`desktop.mjs` types the same prompt into a new chat in the Claude desktop app (19.39161.4, Sonnet 5.5
Medium, computer use on Full control, permission mode Auto) and times it until the reply ends.
Each chat asks for app access (and sometimes "take full control") before working; that wait is
recorded as `waiting_s` and taken out. The app shows no tokens or cost. 2026-12-20, A1-ledger:

| Run | Score | Work time | Waiting for approval |
| --- | --- | --- | --- |
| 1 | 13/13 | 253 s | 434 s |
| 2 | 13/13 | 115 s | 602 s |
| 3 | 13/13 | 103 s | 369 s |

Mean 157 s (median 115 s), against 79 s (plain) and 64 s (cold) with this server. A2 can't run there:
the app gives computer use view-only access to browsers and does web work in its own browser.

### A3-helpdesk, by script form

2026-12-24, Sonnet 5.5, 3 runs each (`--conditions cold-steps,cold-code,cold-both`):

| Form | Pass | Time | Calls | run_script calls | Cost |
| --- | --- | --- | --- | --- | --- |
| steps | 2/3 (one missed an escalation: 29/30) | 60 s | 27.7 | 0 | $0.17 |
| code | 3/3 | 61 s | 22.0 | 1.3 | $0.15 |
| both offered | 3/3 | 58 s | 21.0 | 1.3 | $0.16 |

On a real screen the model mostly doesn't script, whatever the form: 5 of 9 runs made no run_script
call and went screenshot, click, screenshot, click. The one run that scripted the whole job (both
offered, step lists) took 8 calls and 51 s. So here the form matters less than getting the model to
script at all; in the eval, where screenshots show nothing, it always does.
