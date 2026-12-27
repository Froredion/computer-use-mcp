# Real-screen benchmark

Does this fork make an agent faster at real GUI work? This runs the same jobs, on macOS or Windows, through the
original screenshot-driven server ([domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp)
as of `0c9d517`, the commit this fork started from) and through this one, on a real screen, and
times them end to end.

## Results

Against Skydive (the ChatGPT app's live computer use), and what it was seen doing: [SKYDIVE.md](SKYDIVE.md).

### macOS

2026-12-03, Claude Sonnet 5.5, a Mac mini (macOS 27, 2560×1440), 2 runs per job and setup. All 24 runs passed.

| Job | Original | This fork, empty memory | This fork, with memory |
| --- | --- | --- | --- |
| Calculator: 4821 × 37 | 6.5 s, 3 calls | 6.2 s, 2 calls | 6.8 s, 2 calls |
| TextEdit: type a note, save it through the Save dialog | 48.6 s, 29.5 calls | 18.9 s, 3.5 calls | 17.6 s, 5.5 calls |
| Safari: open example.com, follow its link | 14.8 s, 9.5 calls | 15.7 s, 2 calls* | 14.4 s, 1.5 calls* |
| System Settings: read the macOS version | 8.2 s, 4 calls | 6.7 s, 2 calls | 5.4 s, 1 call |
| **Average per job** | **19.5 s, 11.5 calls, 7 screenshots, $0.084** | **11.9 s, 2.4 calls, 0.3 screenshots, $0.036** | **11.1 s, 2.5 calls, 0 screenshots, $0.032** |

\* One run of each sat out a 15 s timeout. The model waited for "Example Domain" to go away, but the
next page's heading, "Example Domains", contains it; the run with memory then replayed that kept
script. The other runs took 6.6 s and 6.1 s. Fixed since: memory no longer keeps a script with a
failed or timed-out step, and the timeout now names what still matches.

What it shows:

- Short jobs barely change: Calculator takes about 6 s either way, since most of it is the model thinking.
- The gain grows with the steps. Saving a document through the Save dialog took 2.6 times less time
  and 5 to 8 times fewer calls, and the original's two runs of it varied from 25 s to 72 s.
- With memory, a job done before is often one call: the script kept from the earlier run is replayed.

Caveats: 2 runs per cell on one Mac; timings vary from run to run (most for the original), and with
the model and its load. Treat it as a direction and a magnitude, not a precise ratio. These are four
jobs we chose; they measure speed, not general capability. For that, see
[What these benchmarks don't show](../../README.md#what-these-benchmarks-dont-show) (OSWorld, and
why there's no Linux bench yet).

### Windows

Not measured yet. The same four jobs run on Windows (see [Running it on Windows](#running-it-on-windows)):

| Job | macOS | Windows |
| --- | --- | --- |
| T1 | Calculator: 4821 × 37 | Calculator: 4821 × 37 |
| T2 | TextEdit: type a note, save it through the Save dialog | Notepad: the same note, saved through the Save dialog |
| T3 | Safari: open example.com, follow its link | Microsoft Edge (in its own profile): the same |
| T4 | System Settings: read the macOS version | Settings: read the Windows version and OS build |

## Method

Each run:

1. Opens the job's app, freshly, and empties `~/cu-bench`.
2. Starts a headless Claude Code session: `claude -p "<job>"` with only the server under test connected
   (`--strict-mcp-config`), no built-in tools (`--tools ""`), no user settings (`--setting-sources project`),
   so nothing but the server's own tools and instructions is in play.
3. Checks the result by script: the answer for Calculator, the browser and the settings job, the saved
   file's text for TextEdit or Notepad. The model's own claim of success doesn't count.
4. Records wall time, tool calls, screenshots, turns and cost (from Claude Code's `stream-json`
   output), and quits the app.

The setups are `upstream` (the original server), `ours-cold` (this one, with an empty memory) and
`ours-warm` (this one, with the memory its `ours-cold` run of the same job left behind). Each prompt
also tells the model to work only in the job's app.

## Running it on macOS

Needs a Mac, the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in, and
Accessibility and Screen Recording permission for the terminal you run it from (the servers act
through it). The original server sends full screenshots to the model, so run it with nothing private
on screen. It won't start while Calculator, TextEdit, Safari or System Settings is running, since it
quits them between runs. About 30 minutes and US$2 for the full set.

```sh
npm install
npm run build          # this server
npm run bench:setup    # the original, built from this repo's history into .bench-baseline/
npm run bench:real -- --reps 2
npm run bench:real -- --only T2 --reps 1 --conditions upstream,ours-cold   # a quick comparison
```

It prints a table per job and overall, and writes `results.jsonl`; each run's full event log is kept
in the folder its record names (`run_dir`), so a slow or failed run can be read back call by call.

## Running it on Windows

`run.mjs` picks the Windows jobs by itself on Windows; the commands are the same. It needs:

- Windows 10 or 11 (desktop editions: Windows Server has no Calculator app or Windows 11 Notepad),
  Node.js 20+, git, and the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in
  (the native `claude.exe` or npm's `claude.cmd`, either works).
- An unlocked, interactive desktop for the whole run. Over Remote Desktop, minimising or closing the
  RDP window locks or stops rendering the session: stay connected, or disconnect with
  `tscon %sessionname% /dest:console` (from an elevated prompt) so the desktop stays live.
- A normal (not elevated) terminal, with the apps not elevated either: Windows only lets a process
  drive apps at its own privilege level.
- Display scaling at 100% for a like-for-like comparison. The original server sizes screenshots from
  the physical capture, so under scaling its clicks land in the wrong place (one of the things this
  fork fixes); measured at 150% the result would mostly show that bug.
- Notepad set to start fresh: in Windows 11 Notepad, Settings → *Opening Notepad* → *Start new
  session and discard unsaved changes* (otherwise each run reopens the tabs of the last one).
- Edge's bench profile prepared once. The Edge job runs Edge with its own profile, in
  `%LOCALAPPDATA%\cu-bench-edge`, so it never touches yours and closes only its own windows. Open it
  once with `npm run bench:real -- --edge-profile`, dismiss any welcome, sign-in or sync screens, and
  close it; later runs start straight on a blank tab.

Like on the Mac, it won't start while Calculator, Notepad or a visible Edge window is open, since it
closes those between runs (Settings is closed and reopened regardless: it holds nothing to lose).
It drives the real screen and the original server sends full screenshots to the model, so run it with
nothing private on screen. Notes are saved to `%USERPROFILE%\cu-bench`, which it empties before each run
and removes at the end.

```powershell
npm install
npm run build          # this server, and its C# helpers (with the compiler built into Windows)
npm run bench:setup    # the original, built from this repo's history into .bench-baseline/
npm run bench:real -- --edge-profile                 # once per machine, see above
npm run bench:real -- --only T1 --reps 1             # a quick check that everything starts
npm run bench:real -- --reps 2
```

Each record in `results.jsonl` names the OS it ran on (`os`), so Mac and Windows results can be put
side by side.
