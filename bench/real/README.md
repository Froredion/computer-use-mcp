# Real-screen benchmark

Does this fork make an agent faster at real GUI work? This runs the same jobs, on macOS or Windows, through the
original screenshot-driven server ([domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp)
as of `0c9d517`, the commit this fork started from) and through this one, on a real screen, and
times them end to end.

## Results

Against Skydive (the ChatGPT app's live computer use), and what it was seen doing: [SKYDIVE.md](SKYDIVE.md).
Against Opensky (an open-source desktop agent modelled on Skydive), driven the same way: [OPENSKY.md](OPENSKY.md).
The machines' full specs (chip, memory, OS build, display, app versions): [../MACHINES.md](../MACHINES.md).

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

2026-12-27, Claude Sonnet 5.5, a Windows 11 Pro laptop (build 26300, 2560×1600 at 100% for the run),
2 runs per job and setup. All 42 runs passed. Seconds are work time (from the session's first call to its
last, the same clock as the macOS table's later runs), not counting Claude Code's start-up and the final answer.

| Job | Original | This fork, empty memory | This fork, with memory |
| --- | --- | --- | --- |
| T1 Calculator: 4821 × 37 | 6.7 s, 4 calls | 9.7 s, 2 calls* | 3.4 s, 3 calls |
| T2 Notepad: type a note, save it through the Save dialog | 35.5 s, 22 calls | 11.4 s, 9 calls | 11.1 s, 8.5 calls |
| T3 Edge: open example.com, follow its link | 10.2 s, 6 calls | 5.1 s, 2 calls | 4.7 s, 1 call |
| T4 Settings: read the Windows version and OS build | 54.8 s, 29 calls | 22.5 s, 4.5 calls* | 22.5 s, 7 calls |
| **Average, T1-T4** | **26.8 s, 15.3 calls, 7.5 screenshots, $0.111** | **12.2 s, 4.4 calls, 0.9 screenshots, $0.059** | **10.4 s, 4.9 calls, 1.3 screenshots, $0.058** |
| H1 File Explorer: rename a file | 11.6 s, 7 calls | 6.1 s, 4 calls | 9.8 s, 4 calls |
| H2 Edge: fill in and submit a sign-up form | 12.2 s, 10 calls | 6.0 s, 2.5 calls | 10.8 s, 6 calls |
| H3 Settings: read whether the mode is Light, Dark or Custom | 13.7 s, 7 calls | 6.1 s, 2.5 calls | 4.5 s, 2.5 calls |
| **Average, held out (H1-H3)** | **12.5 s, 8 calls, 3.7 screenshots, $0.063** | **6.1 s, 3 calls, 0.5 screenshots, $0.048** | **8.4 s, 4.2 calls, 0.5 screenshots, $0.057** |

\* Two things the run found, fixed since. Calculator: the model waited for "Display is 178377" and Windows
Calculator shows "178,377"; a number now matches however its digits are grouped inside a phrase too. Rerun
with the fix: 3.0 s of work, 3 calls, either setup. Settings: music was playing in another window, so the
screen never looked still and each wait for text that wasn't there ran its full 10 s; a wait now judges
stillness by the window it searches. Settings stays the slowest job even so (21.6 s of work in the rerun):
it opens as a small window with About scrolled out of sight, and the model scrolls and searches for it.

What it shows:

- About twice as fast as the original on both sets, at half the cost, with a fifth to a tenth of the screenshots.
- The Save dialog is where Windows trails macOS: 9 calls against 3.5, since `save_as` (one-call save) is macOS-only for now.
- Memory didn't help on the held-out jobs (8.4 s against 6.1 s with an empty memory); why is not looked into yet.

Caveats as for macOS: 2 runs per cell on one machine, and it was a person's own desktop (other apps open,
music playing), not a clean one.

Against BUA Dive (github.com/AliSharjeell/BUADive v1.0.0, a Windows agent with its own tools and loop, run
with `--agent buadive` on Gemini Helium Low, effort low, the model its author benchmarks with), same machine,
same day, same checks. End-to-end seconds (start to exit), since BUA Dive has no separate start-up to split off:

| Job | Original | This fork (Sonnet 5.5, empty memory) | This fork (Haiku 5.5, empty memory) | BUA Dive (Gemini Helium Low) |
| --- | --- | --- | --- | --- |
| T1 Calculator | 10.8 s, 2/2 | 6.2 s, 2/2 | 10.0 s, 2/2 | 8.7 s, 2/2 |
| T2 Notepad save | 40.6 s, 2/2 | 15.8 s, 2/2 | 16.1 s, 2/2 | 22.5 s, 3/3 |
| T3 Edge link | 14.1 s, 2/2 | 8.7 s, 2/2 | 12.4 s, 2/2 | 19.3 s, 2/2 |
| T4 Settings version | 59.1 s, 2/2 | 25.0 s, 2/2 | 28.1 s, 2/2 | 22.8 s, 1/2 |
| H1 Explorer rename | 16.1 s, 2/2 | 10.1 s, 2/2 | 17.8 s, 2/2 | 22.6 s, 1/2 |
| H2 Edge form | 16.4 s, 2/2 | 9.8 s, 2/2 | 9.5 s, 2/2 | 19.7 s, 2/2 |
| H3 Settings mode | 17.2 s, 2/2 | 9.2 s, 2/2 | 12.2 s, 2/2 | 16.6 s, 1/2 |
| **Average** | **24.9 s, 14/14** | **12.1 s, 14/14** | **15.2 s, 14/14** | **18.9 s, 12/15** |

This fork's T1 and T4 (Sonnet) are from the rerun with the fixes above; Haiku ran on 2026-12-28 with them. Haiku
took more calls than Sonnet on most jobs (4.8 against about 3.6), so it was slower here despite faster turns, but
it cost $0.004 a run against Sonnet's $0.05-0.07; its Calculator time includes waiting for a product it worked out
wrong (182277) before reading the right one off the display. One BUA Dive Notepad run is left out: the bench
left an earlier run's tab open in Notepad (fixed since), so it didn't start clean. Its three failures were its
own: File Explorer's window looked empty to it (it reported success anyway), and twice it lost the Settings
window and stopped. Caveats: a different model on each side; each `buadive.exe run` starts its model session
cold (about 5 s to the first reply), where the BUA Dive app keeps one warm; and its local shortcuts for simple
commands (scroll, open a folder or a site without the model) don't come up in these jobs.

The jobs match the macOS ones one for one:

| Job | macOS | Windows |
| --- | --- | --- |
| T1 | Calculator: 4821 × 37 | Calculator: 4821 × 37 |
| T2 | TextEdit: type a note, save it through the Save dialog | Notepad: the same note, saved through the Save dialog |
| T3 | Safari: open example.com, follow its link | Microsoft Edge (in its own profile): the same |
| T4 | System Settings: read the macOS version | Settings: read the Windows version and OS build |
| H1 | Finder: rename a file | File Explorer: the same |
| H2 | Safari: fill in and submit a sign-up form | Edge: the same |
| H3 | System Settings: Appearance (Light, Dark or Auto) | Settings: mode (Light, Dark or Custom) |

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
  close it; later runs start straight on a blank tab. If Windows signs the profile in to your Microsoft
  account by itself, sign it out there (Settings → Profiles → Sign out), or the model sees what syncs.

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
