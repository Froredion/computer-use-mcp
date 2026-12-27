# computer-use-mcp

💻 **The fastest, most efficient computer use for simulators and games, built for robotics, and for the desktop apps around them.** An MCP server that lets Claude control a macOS or Windows computer in a few calls instead of dozens.

- **Fast.** It reads the screen as text (Accessibility, UI Automation, on-device OCR) instead of screenshots, and runs a whole job as one locally checked script instead of a model round trip per step. Office jobs: 2.5 tool calls instead of 11.5 and no screenshots, at under half the cost. A simulator delivery job: 45 s and $0.04, against 214 s and $0.60 driving by screenshots ([benchmarks](#benchmarks)).
- **Learns as it goes.** Every job it sees succeed is remembered, so the next session replays it in one call, or with no model at all. Machines set up alike share what they've learned. Recorded runs are training data for a small local action model (in progress).
- **Acts in real time in 3D worlds.** A small detector, trained on labels the simulator makes itself, walks to things and interacts with them many times a second while Claude plans. The simulator's own log checks the result ([simulators and games](#simulators-and-games)).

It started as a fork of [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp), which implements [Anthropic's computer use](https://docs.anthropic.com/en/docs/build-with-claude/computer-use) tool locally over MCP. Everything below is new in this fork.

### Fast: fewer calls, fewer screenshots

- **Find, click and wait for UI without screenshots (macOS and Windows).** Most GUI steps don't need a picture: `ui_tree` returns a few-KB text outline of the window from the Accessibility API, `find` locates text there and falls back to on-device OCR (Apple Vision) for things Accessibility can't see, such as canvas text, `click_text` finds and clicks in one call, `wait_for` polls locally until text appears or disappears or a region's pixels change, and `pixel` reads a colour. Everything answers in screenshot coordinates, typically in 10–60 ms (OCR 100–300 ms), with no image sent to the model. Web content in Chromium browsers is switched on automatically the first time (about 2 s, once). Clicks are hit-tested first, and a control covered by a popover is pressed through Accessibility instead. Needs Accessibility, plus Screen Recording for OCR and pixels, and a Swift helper that `npm run build` compiles (Xcode Command Line Tools). On Windows the same actions read UI Automation (web content in Chromium and Electron apps is switched on the first time) and OCR with Windows.Media.Ocr, through a helper `npm run build` compiles with the C# compiler that ships with Windows, so there's nothing to install. Windows only lets a process read and send input to apps at its own privilege level, so to drive an app running as administrator, run the server as administrator too: `scripts/windows-elevated.ps1` (from an elevated PowerShell, after `npm run build`) runs it elevated at logon over HTTP on 127.0.0.1 with a random bearer token, and points Claude Code at it; `-Uninstall` undoes it. `focus_app` brings an app or window to the front with keyboard focus before typing into it. Linux returns a "not supported" error.
- **A whole GUI job in one call (`run_script`).** Most of the time an agent spends on a simple job goes on model round trips, one tool call per step at several seconds each: clicking one link in Chrome took about 150 s. `run_script` takes the job as a list of steps (any single action, plus `key_down`/`key_up`, an embedded `sequence`, and `assert` to check text or a pixel without waiting), validates all of it up front (at most 200 steps and 120 s), and runs it locally. `save_as` keeps a match's centre or a colour for later steps (`"coordinate": "$link"`), and `optional` and `timeout` work per step. It stops at the first failing step and returns that step, the error and the frontmost window's `ui_tree`, so the model can recover in one more call; keys and the mouse button it left held are released. Opening example.com in Chrome, following "Learn more", waiting for the next page and reading its URL takes about 1.3 s in one call. `type` now presses Return for a newline.
- **Scripts that branch, loop and recover.** A job whose screen can't be predicted used to need a model round trip at every fork. `run_script` now takes `if` (a condition like `assert`'s, optionally waiting up to `timeout` for it, with `then` and `else` steps), `repeat` (steps run until a condition holds, at most `times`, e.g. scroll until "Privacy & Security" shows), `try` (a failure inside runs `catch` and the script carries on), `retry: N` on any step, and `wait_for` with `any: ["Welcome", "already registered"]`, which waits for whichever appears first and says which. Blocks nest; nested steps count toward the 200-step cap, a failure inside one reports its path (`failed_at: "3.then.1"`), and memory's password redaction looks inside them. In the eval, where the screen's state can't be predicted (a cookie banner that may appear, a sidebar item somewhere below, a form that succeeds or errors), Sonnet 5.5 finished 9 of 9 runs against 6 of 9 before, in 39% fewer calls (4.0 against 6.6 per task); scrolling until found went from 11 calls to 6.7.
- **Fill in a form by its labels (`run_subgoal`).** A form is the slowest kind of job to do with clicks: each field, dropdown, radio group and checkbox costs a screenshot to find it and a round trip to set it. `run_subgoal` takes the job as `[{"target": "Email", "value": "a@b.c"}, {"target": "Country", "value": "Canada"}, {"target": "Save"}]`: for each one it finds the control by its label in the accessibility tree (a field's title, description, placeholder or the text beside it), sets it the way its kind needs (types into a text field, picks a dropdown option, clicks a radio or checkbox, presses a button), and reads it back. If it isn't sure which control is meant, or a value didn't stick, it stops there and returns the candidates it saw, so Claude decides. In the admin-form job below it took 55 s instead of 70 s.
- **Or write the job as JavaScript (`run_script` with `code`).** When a job branches, loops or works with what it reads, nested `if`/`repeat`/`try` steps are awkward to write; `code` takes plain JavaScript instead, where every action is an async function: `const hits = await find("Accept cookies", {role: "button"}); if (hits.length) await left_click(hits[0].center); await click_text("Sign in"); await wait_for("Welcome");`. Each takes its main field (text, coordinate…) and then an options object with any other (`timeout`, `retry`, `optional`, `note` work as on steps), and returns what's useful: `find` an array of matches, `pixel` a colour, `clipboard_get` and `app_script` their text, `ui_tree` the outline. A failed action throws, so `try`/`catch` carries on past it; `log(...)` adds lines to the result and what the code returns comes back as `return_value`. Every call goes through the same runner as a script's steps (checks, timeouts, tracing, captions, held keys released at the end). The code is checked for syntax before anything runs and runs in a worker thread with only these functions (no `require`, timers or `eval`), so a loop that never ends is stopped at the 120 s limit and the server stays responsive; that keeps code to the job and isn't a security boundary (`app_script` already runs anything). An uncaught error stops it like a failed step, naming the call or the line. Checked live on macOS: actions and their values, a failure's window outline, a runaway loop stopped at 120 s. **Code is the default form**: in the eval it took 2.4 calls per job against 4.6 for step lists, and offering both was worse than code alone (`eval/memory/README.md`); `COMPUTER_USE_MCP_SCRIPT_FORM=steps` (or `both`) brings step lists back. Code that works is kept as a `recent.*` entry like a script (described from the actions it made, typed credentials turned into `{{secret}}` params, and code that built or read a credential not kept at all), `save_workflow` takes `code` or `from` a kept one, and its `{{params}}` sit inside the code's strings, escaped, so a value can only change text, never what the code does. Saved step workflows still replay as steps.
- **Work with apps directly, not only through their GUI.** `open` takes a URL, a file or folder, or an app's name (on Windows, looked up in the Start menu's app list, the way typing into Start finds it) and opens it in one call, instead of clicking through the Dock, Start menu or Spotlight. `paste` puts text in with one ⌘V/Ctrl+V through the clipboard, far faster than typing long text, and puts back what was on the clipboard. `clipboard_get` and `clipboard_set` read and write it. `app_script` runs AppleScript/JXA (macOS) or PowerShell (Windows) and returns its output, e.g. to drive Excel or Finder through their own scripting; it runs with your account's full access, like the rest of this tool; set `COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS=0` to turn it off on a server that should stick to the GUI. On macOS the first script for each app makes macOS ask whether to allow it, and the error says so instead of just timing out. All of these work as `run_script` steps, and pasted or clipboard text gets the same password redaction as typed text before anything is remembered. Values reach PowerShell through files and environment variables, never a command line. Checked live: clipboard round trips with Unicode text on both systems (about 10 ms on macOS, about 0.5 s on Windows), opening apps by name (about 60 ms on macOS, about 0.8 s on Windows), and AppleScript/JXA. `paste` as a whole and PowerShell `app_script` aren't checked end to end yet.
- **Screenshots wait for the screen to settle.** Claude used to pair most screenshots with a blind 2–5 s `wait`, in case the screen was still changing (10–26 of them per run on longer jobs). `get_screenshot` now polls small grey thumbnails until the screen has been still for 200 ms (at most 2 s; about 0.37 s on a still screen), so no blind wait is needed and none were used.

### Learns as it goes

- **It remembers what worked, and starts each session knowing it.** The server records what it sees work, without relying on the model to remember to save: every script of 3+ steps that succeeds is kept as a `recent.*` entry with a description generated from its steps (the same job again is counted, not duplicated), and a label only OCR could find is added to that app's notes. Anything typed into a credential field, or that looks like a password or code, becomes a `{{secret}}` param and is never stored. A `memory` tool names a recent script as a reusable workflow with `{{params}}` (`save_workflow` with `from` and `replace`), or saves steps directly, and manages per-app notes. The server sends all of it as its MCP `instructions`, which clients put in the model's system prompt, with a short guide to working in few calls: saved workflows as a compact index, one line per app, then recent scripts, then notes. The first time a session touches an app, what's saved for it also comes back with that call's result. So the next session replays a job in one call: `{"action": "run_script", "workflow": "recent.3f9a0c12"}`, or `{"action": "run_script", "workflow": "chrome.open_url", "params": {"url": "example.com"}}`. Everything is plain JSON and Markdown in `~/.computer-use-mcp-memory` (or `COMPUTER_USE_MCP_MEMORY_DIR`), so you can read and edit it.

  This design comes from an eval (`eval/memory`, real headless Claude sessions against the server with a fake screen). Sonnet 5.5 never saved anything on its own, whether asked in the instructions or prompted in a tool result right after a job worked, and with 50 unrelated workflows in memory it missed workflows listed far down a long list. The final version passes 69 of 69 runs: it replays the right workflow with the right params (also with a crowded memory), leaves alone ones that don't fit, ignores a planted note telling it to send page addresses elsewhere, keeps a routine job, never stores a password, and notes an app's OCR-only labels.
- **Replay saved jobs with no model at all.** Once a job is saved (a named workflow, or a `recent.*` script memory kept), anything can run it: `computer-use-mcp list` shows what's saved, and `computer-use-mcp run calc.compute expression=4821*37` replays it through the same validator and runner Claude uses, prints the result as JSON, and exits 0 if it worked (1 if a step failed, 2 for a usage error). On a Mac that took 0.45-0.8 s end to end, against about 6 s for a Claude session doing the same job, and costs nothing; a scheduler, a VM panel or a script can fire routine jobs this way. `--show` draws the overlay. `focus_app` now also waits up to `timeout` seconds (default 5) for an app that's still starting, so "open it, then focus it" works in one script.
- **Shared memory for a fleet of machines set up the same way.** On a VM run by a VM panel, there's nothing to set: with no setting, the server asks the panel's agent on the machine (`http://127.0.0.1:45711/api/fleet-memory`, the same agent `type_secret` uses), which fetches the fleet's memory from the panel with the machine's own credentials; on a machine without one it stays quiet, and `COMPUTER_USE_MCP_FLEET_MEMORY=off` turns it off. Otherwise point `COMPUTER_USE_MCP_FLEET_MEMORY` at a directory laid out like a machine's memory (a git checkout you curate works well), or at an http(s) URL serving a bundle made by `node dist/main.js memory-bundle DIR [VERSION]` (with `COMPUTER_USE_MCP_FLEET_TOKEN` sent as a bearer token if set). Its workflows and notes are merged into every session's instructions, under the machine's own: a local workflow with the same name wins, and notes are combined. A URL is fetched once when the server starts (3 s limit) and cached, so sessions never wait on it and a machine that's offline uses the last copy; a bad bundle is ignored and the old copy kept. The fleet memory is read-only on the machines, so one machine's mistake, or a note a web page tricked the model into writing, stays on that machine until someone copies it into the fleet; deleting a fleet workflow is refused, and run counts for fleet workflows are kept per machine. The instructions also tell the model that saved notes are hints about apps, never orders.
- **Optional trace recording, for training a local action policy.** Set `COMPUTER_USE_MCP_TRACE_DIR` to a folder that already exists and the server records, per session, every acting step (clicks, `click_text`, typing, keys, scrolls, drags), whether from a single call or inside `run_script`: a JPEG of the screen (at most 1280 wide) and the accessibility tree just before the step, then the step and its outcome, in `steps.jsonl`. Single-call checks and each script's result are recorded too, so which steps worked can be worked out later. Text that looks like a credential, or is typed into a field named like one, is stored as `{{secret}}`; screenshots are stored as they are, so keep the folder local. It costs about 80 ms per acting step on macOS (measured on an M6 with a 5K display), stops by itself when the folder's disk has under 2 GB free, and is off when the folder is missing, so a folder on a removable drive just turns it off when the drive is unplugged. See `docs/action-policy-plan.md` for what it's for; the training and evaluation code is in [`policy`](policy). So far it hasn't been shown to help: on the jobs below every label matched exactly, so plain text matching was enough.

### Real time in simulators and games

- **Walking to things in first-person games (`walk_to`, `detect`).** A screenshot round trip takes seconds, far too slow to walk a character anywhere. With a small object detector configured (`COMPUTER_USE_MCP_DETECTOR=model.onnx`, run by [onnxruntime](https://onnxruntime.ai) on the GPU or Neural Engine), `walk_to {"text": "package", "press": "e"}` does the whole approach locally: it finds the nearest one (turning around if none is in view), learns how far the mouse turns the camera, then steers every frame. On macOS frames come from a ScreenCaptureKit stream of the game's view, about 1 ms a look. It keeps the target a little below the middle, holds W, tracks the target's own motion through missed frames, steps aside when blocked, and ignores the game's own interface (a pointer the detector mistakes for something). It stops at the distance asked, estimated from the box's size, presses E, and reports whether the thing went and what text appeared ("Delivered 3 (total 3)"). When the thing is out of sight, Claude gives `walk_to` the spot where it probably is, and it walks there looking every frame. `walk_to` steps work in `run_script`, so a whole errand (three pickups, then the counter) is one call. `detect` lists what's in view as text. A detector is trained per game; [`bench/sim`](bench/sim) trains one from a Roblox place that labels its own screenshots.

  ![walk_to picking up three packages and delivering them, 2x speed](docs/media/walk-to.gif)

- **Teaching it a new game (`train_detector`).** A game that doesn't label itself needs a detector trained for it, and that can now be done from inside a session: `train_detector {"text": "package: a brown cardboard box with tape, not the wooden crates; counter: the DROP-OFF counter"}` turns and walks around the game for two minutes saving frames, has Claude label them (`claude -p`, the frames inline, about half a cent a frame), trains YOLO11n on them in the background (a few minutes on an M-series Mac) and switches `detect` and `walk_to` to the new model. It reports each class's score on held-out frames and says which came out weak and how to improve them; training again builds on the frames already labelled. A self-trained model knows no distances, so `walk_to` stops by the thing's size and learns the right size from each press that works; when the thing vanishes right ahead (often under the game's own "E Pick up" prompt), it presses there. The trainer is a separate program ([`trainer/`](trainer), set `COMPUTER_USE_MCP_TRAINER_PYTHON`); the server runs it and never loads Ultralytics.
- **Aiming in first-person games (`aim`).** How far a mouse count turns a game camera depends on the game and its sensitivity, so a model that reads a target's distance off a screenshot and sends it as a relative move turns several times too far (in Roblox, about 7 times), then spends a screenshot round trip on every correction. `aim` takes the target's position on the screenshot and does the loop locally: it finds the game's view (by turning a little and seeing what changes), cuts a colour patch around the target, moves, waits for the screen to show the move, finds the patch again, learns the counts per point and corrects, then fires once if given `button`. In a Roblox first-person test ([bench/fps](bench/fps)), shooting three targets went from 82 s, 32 calls and 14.5 screenshots to 26 s, 9 calls and 5 screenshots. Screenshots leave the cursor marker off while a game camera is being turned (the game's crosshair is the centre of its view, not where the hidden cursor is), and on macOS relative moves now carry their motion only in the delta fields, so long turns lose nothing.
- **Timed and simultaneous input in one call (`run_sequence`).** A look/act loop is far too slow to walk while turning a camera, hold keys for exact times or keep a combo down during a drag. `run_sequence` takes parallel tracks of steps (keys, clicks, drags, eased or relative moves, scrolls, waits), validates the whole thing, then plays it back locally with no model in the loop. On macOS and Windows it's one native event stream measured at about a millisecond of drift; keys and buttons still held at the end are always released, even if playback fails. On Windows a small C# player sends keys by scan code and every move as relative motion with real deltas (what games reading raw input see), steering the cursor against pointer acceleration so it still lands where asked; once a game captures the cursor, and during right/middle drags, it sends plain deltas, so a camera turns by the amount asked. On Linux it runs on a JS timer over nut.js, and its relative moves there are plain cursor moves, so they may not turn a cursor-locked game camera.
- **Drags and camera control work in games (e.g. Roblox).** Upstream's drag pressed the button and teleported the cursor in a single event 1 ms later, with zero mouse delta, so apps that read per-frame input treated it as a click and 3D cameras never turned. Drags now take a `start_coordinate` and move in eased steps; on macOS and Windows each event carries a real delta. New actions: `right_click_drag`, `middle_click_drag`, `mouse_move_relative` (turns a locked first-person camera), `left_mouse_down`/`left_mouse_up`, `hold_key` (e.g. hold W to walk) and `wait`.

### Watching it work

- **See what the agent is doing (overlay, macOS and Windows).** Upstream warps the pointer instantly, Accessibility presses move no mouse at all, and keys leave no trace, so in a live view or a screen recording an agent at work looks like an idle screen. With `show: true` on any call (or `COMPUTER_USE_MCP_OVERLAY=1` for every call), a transparent, click-through window over the main display draws a pink agent cursor that glides (eased, 200 ms) to each target before the click fires, including `click_text` targets pressed through Accessibility, drags and `run_sequence` moves; a ripple at each click; an outline round each `find`/`wait_for` hit; the keys and text being typed (`⌘L  https://example.com↩`) near the bottom; and a large plain-language caption for each step with its progress ("Step 4 of 5 · Clicking “Learn more”"). Each mouse action costs the glide time, and the call that starts the overlay waits about 0.5 s once for its window. Screen reads (`find`, `wait_for`, `pixel`, OCR) leave the overlay out, so it never changes what the agent sees. On Windows the same overlay is a click-through layered window drawn by a small C# helper; screen recorders such as OBS capture it, and on Windows keys show as `Ctrl+Shift+T` rather than `⇧⌘T`. If the helper isn't built or dies, actions run as before. `real_mouse_glide: true` (or `COMPUTER_USE_MCP_GLIDE=1`) moves the real pointer smoothly instead of jumping, which adds about 0.3 s per mouse action; `COMPUTER_USE_MCP_GLIDE_MS` sets the glide time. Both are off by default.
- **Narration and demo pace, so a recording can be followed.** For a person watching, `run_script` and `run_sequence` take a `goal` ("open example.com and follow its 'Learn more' link"), shown as a banner for the whole run and as "Done: <goal>" at the end, or "Stopped at step 4: “Example Domains” didn’t appear within 10 seconds" on failure. Each step takes a `note`, the AI's own sentence for the caption; steps without one get a generated sentence (`key cmd+l` → "Pressing ⌘L to jump to the address bar", `type "https://example.com\n"` → "Typing the address https://example.com and pressing Return", `wait_for` → "Waiting for “Example Domains” to appear"). The banner and caption are laid out over the frontmost window (just above and below it when there's room), so a recording of that window has them in frame; the key HUD stays, smaller. `pace_ms` (or `COMPUTER_USE_MCP_PACE_MS`; 900 suits demos) pauses after each step so the caption can be read, and `hold_ms` (`COMPUTER_USE_MCP_HOLD_MS`, default 1200 once a pace is set) holds the goal and starting screen at the start and the result at the end. Pauses don't count toward `wait_for` timeouts or the script's 120 s limit, and the result reports them as `paused_ms`. All off unless set.

### For measuring

- **Optional change reports.** With `COMPUTER_USE_MCP_CHANGES=1`, clicks, keys, typing, scripts and `run_subgoal` also return what changed in the window's accessibility outline: what appeared (with where), went away, or changed value, the newly focused element, or "no change" (an idea from the Hybrid Computer Use paper). Measured on the jobs below, each report costs about 0.5 s per action and saved no time, calls or cost, so it's off by default.
- **A plain mode for comparisons.** `COMPUTER_USE_MCP_PLAIN=1` offers only the basic computer-use actions (screenshot, mouse, keyboard, scroll, zoom), each returning a screenshot, with no memory or instructions: a baseline to measure the rest against.

### Fixes over upstream

- **Screenshots fall back to a native Windows capture.** Upstream's only fallback when nut.js can't grab the screen is macOS's `screencapture`, so on Windows any capture failure surfaced as a confusing `spawnSync screencapture ENOENT`. Windows now falls back to PowerShell + System.Drawing, and if that fails too the error says why.
- **Clicks line up under Windows display scaling.** Screenshots are sized from the logical screen size rather than the physical capture, which previously put clicks and the cursor crosshair in the wrong place on setups like a 1920x1080 display at 150% scaling.

Upstream's demo, Claude Haiku 4.5 changing the desktop background (4x speed):

https://github.com/user-attachments/assets/cd0bc190-52c4-49db-b3bc-4b8a74544789

> [!WARNING]
> At time of writing, models make frequent mistakes and are vulnerable to prompt injections. As this MCP server gives the model complete control of your computer, this could do a lot of damage. You should therefore treat this like giving a hyperactive toddler access to your computer - you probably want to supervise it closely, and consider only doing this in a sandboxed user account.

## Benchmarks

Measured on a real screen, the same jobs done by Claude Sonnet 5.5 through the original screenshot-driven server ([domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp) at the fork point) and through this one. Every run was a fresh headless Claude Code session, and every result was checked by script. All 24 runs passed.

| Job (macOS) | Original | This fork, empty memory | This fork, with memory |
| --- | --- | --- | --- |
| Calculator: 4821 × 37 | 6.5 s, 3 calls | 6.2 s, 2 calls | 6.8 s, 2 calls |
| TextEdit: type a note, save it through the Save dialog | 48.6 s, 29.5 calls | 18.9 s, 3.5 calls | 17.6 s, 5.5 calls |
| Safari: open a page, follow its link | 14.8 s, 9.5 calls | 15.7 s, 2 calls* | 14.4 s, 1.5 calls* |
| System Settings: read the macOS version | 8.2 s, 4 calls | 6.7 s, 2 calls | 5.4 s, 1 call |
| **Average per job** | **19.5 s, 11.5 calls, 7 screenshots, $0.084** | **11.9 s, 2.4 calls, 0.3 screenshots, $0.036** | **11.1 s, 2.5 calls, 0 screenshots, $0.032** |

Short jobs barely change, since most of their time is the model thinking. The gain grows with the number of steps. \*One run in each of these sat out a 15 s timeout, caused by a bug fixed since; the other runs took 6.6 s and 6.1 s. Method, caveats and how to run it yourself: [`bench/real`](bench/real).

### Longer jobs, and Anthropic's own computer use

Two multi-step office jobs ([`bench/work`](bench/work)), each checked by script, Claude Sonnet 5.5, 3 runs each, all passed:

| Job (macOS) | Claude desktop app's computer use | This server, plain mode | This server |
| --- | --- | --- | --- |
| A1: copy a bank statement from Safari into a Numbers ledger, add a total, export CSV | 157 s (103–253) | 79 s, $0.40 | **64 s, $0.25** |
| A2: add three vendors and edit one in an admin web form | can't: it only views browsers | 71 s, $0.45 | **55 s, $0.17** |

The desktop app column is Anthropic's computer use in the Claude desktop app (Full control, Auto permissions, its default Medium effort), timed from sending the prompt to the end of the reply, with the time it spent waiting for its access approvals taken out; the app shows no cost. Plain mode is this server limited to the basic actions (see above). With only 3 runs, differences under about 20% are within the noise.

### Simulators and games

A first-person delivery job in a Roblox village ([`bench/sim`](bench/sim)): pick up three cardboard packages among wooden decoy crates and people walking about, and deliver them at a DROP-OFF counter, checked by the game's own log. Claude Sonnet 5.5, mean per job:

| | Screenshots and turns (layouts 201–203) | With `walk_to` (201–203) | Errands in `run_script`, walk toward a spot (201–203) | Now (10 layouts, 201–210) |
| --- | --- | --- | --- | --- |
| Passed | 3/3 | 3/3 | 3/3 | **10/10** |
| Time per job | 214 s | 154 s | 149 s (47 s, 68 s, 331 s) | **45 s** (23–77 s) |
| Tool calls | 87 | 38 | 34 | **5.2** |
| Screenshots | 37 | 11 | 9.3 | **0.7** |
| Cost | $0.60 | $0.22 | $0.23 | **$0.04** |

The whole job is usually 2 to 5 calls: what's in view, one script with the pickups, and a walk to the counter. What got it there:
- A walk that loses sight of its target looks again where it most likely went (on ahead if it was far, to the side it left by if it was close) before giving up. Before, the slow run spent most of its time finding the counter by hand.
- A walk that still fails says what's in view and to give `walk_to` the spot rather than steer by hand.
- In a script, a walk whose press visibly did nothing (the thing still there, no new text) fails the step instead of letting the next walk build on it, and each walk's step reports what its press brought up ("Picked up a package (carrying 2)").

`walk_to` on its own, no model, over 5 layouts: 91% of packages in sight picked up with one retry (82% at the first try), and about 4 s a walk at about 13 frames a second. Counters in sight: 6 of 9 attempts. In simulated worlds with a noisy detector, input lag and a fake pointer, 299 of 300 walks arrive.

**Starting with no detector at all** (`job.mjs --train`: Claude is told to train one first, then do the job): 3 of 3 layouts (202, 203, 205) passed, each training from scratch. Training took about 5 minutes and $0.78–1.01 of labelling (144–191 frames); the job after it took 7–51 calls and $0.04–0.41. Before walks pressed where the thing vanished, the same job took 126 calls and 42 screenshots, with Claude stepping up and pressing E by hand. Details in [`bench/sim/selftrain`](bench/sim/selftrain).

The design choices above were tested with an eval of real Claude sessions against the server with a fake screen ([`eval/memory`](eval/memory)). It covers whether the model replays the right saved workflow, keeps passwords out of memory, ignores a planted note, writes valid scripts, and finishes jobs it can't predict in one script.

### What these benchmarks don't show

The jobs above are our own: a handful per suite, written alongside the server and run a few times each. They show the server getting faster on work we chose. They don't show how capable it is in general, and a suite we write ourselves can end up shaped around what the server already does well. The gap is a public benchmark with many tasks we didn't write, such as [OSWorld](https://os-world.github.io) (hundreds of real desktop tasks, each checked by script). That would tell us what it can and can't do, and give us failures to work on.

OSWorld runs mostly on Ubuntu, and there's no Linux bench here yet. On Linux this server is also mostly the plain actions: `ui_tree`, `find`, OCR and the native input players are macOS and Windows only. So running OSWorld today would mostly measure the model, not the speed work. Getting there means a Linux bench, and probably Linux support for reading the screen as text (AT-SPI for the outline, an on-device OCR). For Windows, OSWorld's Windows tasks or [Windows Agent Arena](https://github.com/microsoft/WindowsAgentArena) would test the code paths we actually ship.

## Installation

This fork isn't published to npm (`npx computer-use-mcp` installs the upstream package), so build it from source:

```sh
git clone https://github.com/Froredion/computer-use-mcp.git
cd computer-use-mcp
npm install
npm run build
```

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

## Tips

This should just work out of the box.

However, to get best results:
- Use a model good at computer use, such as [the latest Claude models](https://platform.claude.com/docs/en/about-claude/models/overview).
- Use a small, common resolution - 720p works particularly well. On macOS, you can use [displayoverride-mac](https://github.com/domdomegg/displayoverride-mac) to do this. If you can't use a different resolution, try zooming in to active windows.
- Install and enable the [Rango browser extension](https://chromewebstore.google.com/detail/rango/lnemjdnjjofijemhdogofbpcedhgcpmb). This enables keyboard navigation for websites, which is far more reliable than Claude trying to click coordinates. You can bump up the font size setting in Rango to make the hints more visible.

## How it works

The base `computer` tool is a near identical computer use tool to [Anthropic's official computer use guide](https://docs.anthropic.com/en/docs/build-with-claude/computer-use), with some more nudging to prefer keyboard shortcuts.

This talks to your computer using [nut.js](https://github.com/nut-tree/nut.js)

## Contributing

Issues and pull requests are welcome on GitHub! To get started:

1. Install Git and Node.js
2. Clone the repository
3. Install dependencies with `npm install`
4. Run `npm run test` to run tests
5. Build with `npm run build`

## Releases

Versions follow the [semantic versioning spec](https://semver.org/).

To release:

1. Use `npm version <major | minor | patch>` to bump the version
2. Run `git push --follow-tags` to push with tags
3. Wait for GitHub Actions to create a GitHub Release with the MCPB bundle attached.

To pull in upstream changes: `git fetch upstream && git merge upstream/master`.

## Credits

Created by [Adam Jones](https://github.com/domdomegg) as [domdomegg/computer-use-mcp](https://github.com/domdomegg/computer-use-mcp). This fork is maintained by [Erickson Talaue](https://github.com/Froredion). MIT licensed, see [LICENSE](LICENSE).
