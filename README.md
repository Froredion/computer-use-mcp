# computer-use-mcp

💻 **Fast computer use for Claude, on macOS and Windows, for desktop apps and 3D simulators.** An open-source (MIT) MCP server: Claude, or any MCP client, does a screen job in a few calls instead of dozens. It reads the screen as text instead of screenshots, runs a whole job as one checked script, and remembers what worked.

On the same jobs, Claude with this server beats Skydive, the ChatGPT app's live computer use: **7.4 s against 10.9 s** a job on the Mac desktop and **32 s against 53 s** on a Roblox delivery job. Every run of both passed. Opensky, an open-source agent modelled on Skydive, passed 10 of 29 desktop runs and none of the Roblox ones.

## Benchmarks

Every run below started a fresh session and was checked by a script (the saved file, the app's display, the game's own log), never by what the agent said. Each bench folder has the method and the commands to rerun it.

### Against Skydive and Opensky (macOS)

Seven desktop jobs, the last three held out (written after the server's tuning, run with `--only H`). Seconds of work, from the prompt to the answer, with session start-up left out for every arm. Means over passing runs. 2026-12-27/28, on one Mac.

| Job | Claude Haiku 5.5 + this server | Skydive (ChatGPT app) | Opensky 0.9.18 (GPT-6.1 Terra) |
| --- | --- | --- | --- |
| T1 Calculator: 4821 × 37 | **7.5 s** | 19.0 s | 25.8 s (3/5 passed) |
| T2 TextEdit: save a note through the Save dialog | 11.5 s | **9.5 s** | 0/5 passed |
| T3 Safari: open a page, follow its link | **10.1 s** | 12.2 s | 21.2 s (2/5) |
| T4 System Settings: read the macOS version | **3.8 s** | 7.5 s | 12.0 s (3/5) |
| H1 Finder: rename a file | 5.7 s | **5.0 s** | 0/3 |
| H2 Safari: fill in and submit a sign-up form | **7.4 s** | 13.5 s | 0/3 |
| H3 System Settings: read the Appearance | **6.0 s** | 9.3 s | 34.3 s (2/3) |
| **Average, passed** | **7.4 s, 29/29** | **10.9 s, 29/29** | **10/29** |

Roblox first-person delivery job ([`bench/sim`](bench/sim)): in a village with wooden decoy crates and people walking about, pick up three cardboard packages and deliver them at a DROP-OFF counter.

| Layout | Claude Sonnet 5.5 + this server | Skydive | Opensky |
| --- | --- | --- | --- |
| 201 | **39.1 s** | 77.2 s | failed |
| 202 | **29.4 s** | 48.0 s | failed |
| 203 | **27.9 s** | 35.0 s | failed |

Ours did each job in 2–3 calls with no screenshots: one `detect`, then the whole errand (three pickups and the counter) as a single script of `walk_to` steps.

![walk_to picking up three packages and delivering them, 2x speed](docs/media/walk-to.gif)

Caveats. Each arm uses a different model: Skydive's isn't published (secondary sources say GPT-6.1 Terra, and it may pick a model per job), so we compare our best setup per job (Haiku on the desktop, Sonnet in Roblox). Our Roblox detector was trained on labels the game makes itself, which Skydive doesn't get. Skydive's 6–8 s session start is left out of its times. What we saw it do, measured apart from inferred: [`bench/real/SKYDIVE.md`](bench/real/SKYDIVE.md) and [`bench/real/OPENSKY.md`](bench/real/OPENSKY.md).

### Against BUA Dive (Windows)

The same seven jobs on Windows 11 (Notepad, Edge, File Explorer, Settings), 2 runs each, end to end from start to exit, 2026-12-27/28 on one laptop:

| | Original upstream server (Sonnet 5.5) | This server, Sonnet 5.5 | This server, Haiku 5.5 | [BUA Dive](https://github.com/AliSharjeell/BUADive) v1.0.0 (Gemini Helium Low) |
| --- | --- | --- | --- | --- |
| Average per job | 24.9 s | **12.1 s** | 15.2 s | 18.9 s |
| Passed | 14/14 | **14/14** | **14/14** | 12/15 |

Haiku cost $0.004 a run, against Sonnet's $0.05–0.07. Per-job numbers and caveats: [`bench/real`](bench/real#windows).

### It remembers

Every job that works is kept, so the next session replays it instead of working it out again. The same jobs run cold (empty memory) and again with what the cold run left, Claude Sonnet 5.5:

| | Original upstream server | This server, empty memory | This server, with memory |
| --- | --- | --- | --- |
| macOS, 4 jobs | 19.5 s, 11.5 calls, 7 screenshots, $0.084 | 11.9 s, 2.4 calls, 0.3 screenshots, $0.036 | **11.1 s, 2.5 calls, 0 screenshots, $0.032** |
| Windows, 4 jobs | 26.8 s, 15.3 calls, 7.5 screenshots, $0.111 | 12.2 s, 4.4 calls, 0.9 screenshots, $0.059 | **10.4 s, 4.9 calls, 1.3 screenshots, $0.058** |

A saved job can also be replayed with no model at all: `computer-use-mcp run calc.compute expression=4821*37` took 0.45–0.8 s on a Mac, against about 6 s for a Claude session doing the same job. On the three held-out Windows jobs memory didn't help (8.4 s against 6.1 s cold); we haven't found out why yet. Details: [`bench/real`](bench/real).

### More benches

- **Office jobs against the Claude desktop app's computer use** ([`bench/work`](bench/work), Sonnet 5.5, 3 runs each, all passed): copying a bank statement from Safari into a Numbers ledger took **64 s and $0.25**, against 157 s in the desktop app. Filling in an admin web form took **55 s and $0.17**; the desktop app can't do that job, since it only views browsers.
- **Roblox delivery job over 10 layouts** ([`bench/sim`](bench/sim)): 10/10 passed, 45 s, 5.2 calls and $0.04 a job, against 214 s, 87 calls and $0.60 driving by screenshots. Starting with no detector at all (Claude trains one first, about 5 minutes and $1 of labelling) also passed 3 of 3 layouts ([`bench/sim/selftrain`](bench/sim/selftrain)).
- **Aiming in a first-person game** ([`bench/fps`](bench/fps)): shooting three targets took 26 s and 9 calls, against 82 s and 32 calls by screenshots.
- **Model behaviour** ([`eval/memory`](eval/memory)): real Claude sessions against a fake screen. They check that the model replays the right saved workflow, keeps passwords out of memory, ignores a planted note, and finishes jobs whose screen it can't predict.

### What these benchmarks don't show

The jobs above are our own: a handful per suite, written alongside the server and run a few times each. They show the server getting faster on work we chose. They don't show how capable it is in general, and a suite we write ourselves can end up shaped around what the server already does well. The gap is a public benchmark with many tasks we didn't write, such as [OSWorld](https://os-world.github.io), which has hundreds of real desktop tasks, each checked by script.

OSWorld runs mostly on Ubuntu, and there's no Linux bench here yet. On Linux this server mostly offers the plain actions: `ui_tree`, `find`, OCR and the native input players are macOS and Windows only. So running OSWorld today would mostly measure the model, not the speed work. Getting there means a Linux bench, and probably Linux support for reading the screen as text (AT-SPI for the outline, an on-device OCR). On Windows, OSWorld's Windows tasks or [Windows Agent Arena](https://github.com/microsoft/WindowsAgentArena) would test the code paths we actually ship.

## What it does

The full reference is in [`docs/features.md`](docs/features.md).

- **Reads the screen as text.** `ui_tree`, `find`, `click_text` and `wait_for` use the Accessibility API on macOS and UI Automation on Windows, with on-device OCR for what those can't see. They answer in 10–60 ms with no image sent to the model.
- **Runs a whole job in one call.** `run_script` takes the job as JavaScript (or a list of steps) and runs it locally. It can branch, loop, retry and check its own result. If a step fails, it returns that step and the window's outline. `run_subgoal` fills in a form by its labels.
- **Works with apps directly.** `open` takes an app, file or URL; it also has `paste`, the clipboard, and `app_script` (AppleScript/JXA or PowerShell).
- **Learns as it goes.** Scripts that work are kept and offered to the next session, with passwords turned into `{{secret}}` params. Saved jobs replay from the command line with no model. Machines set up alike can share one memory. Optional trace recording collects training data for a small local action model (in progress, [`docs/action-policy-plan.md`](docs/action-policy-plan.md)).
- **Real time in 3D worlds.** `walk_to` and `detect` use a small object detector to walk to things and interact with them many times a second. `train_detector` teaches it a new game from inside a session, `aim` turns a game camera onto a target, and `run_sequence` plays timed, simultaneous input.
- **Watchable.** An optional overlay shows the agent's cursor, clicks, keys and a caption for each step, and a demo pace makes a recording easy to follow.

> [!WARNING]
> Models make mistakes and are vulnerable to prompt injection, and this server gives the model full control of your computer. Supervise it, and consider running it in a separate user account or a VM.

## Installation

This server isn't on npm (`npx computer-use-mcp` installs the upstream package), so build it from source:

```sh
git clone https://github.com/Froredion/computer-use-mcp.git
cd computer-use-mcp
npm install
npm run build
```

On macOS the build compiles a Swift helper (needs the Xcode Command Line Tools), and the server needs Accessibility, plus Screen Recording for OCR. On Windows it compiles C# helpers with the compiler that ships with Windows, so there's nothing to install. To drive apps running as administrator, see `scripts/windows-elevated.ps1`.

Then point your MCP client at `dist/main.js`. For Claude Code:

```sh
claude mcp add computer-use -- node /absolute/path/to/computer-use-mcp/dist/main.js
```

For Claude Desktop, Cursor and other clients that use JSON config:

```json
{
  "mcpServers": {
    "computer-use": {
      "command": "node",
      "args": ["C:\\absolute\\path\\to\\computer-use-mcp\\dist\\main.js"]
    }
  }
}
```

Tagged releases also attach a `computer-use-mcp.mcpb` bundle, which Claude Desktop can install directly.

## Contributing

Issues and pull requests are welcome. `npm install`, `npm run test`, `npm run build`. To release, run `npm version <major | minor | patch>` and `git push --follow-tags`; GitHub Actions creates the release with the MCPB bundle attached.

## Credits

Maintained by [Erickson Talaue](https://github.com/Froredion). It started as a fork of [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp) by [Adam Jones](https://github.com/domdomegg), which implements [Anthropic's computer use](https://docs.anthropic.com/en/docs/build-with-claude/computer-use) tool locally over MCP (`git fetch upstream && git merge upstream/master` pulls in its changes). MIT licensed, see [LICENSE](LICENSE).
