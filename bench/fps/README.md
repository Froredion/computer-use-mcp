# First-person benchmark (Roblox Studio, macOS and Windows)

Can an agent aim and shoot in a first-person game through this server? This bench answers it in a
Roblox play test it builds itself, and checks results with the game's own log, never with what the
model says.

- `place.mjs` writes the place: a baseplate, the player locked in first person and unable to walk,
  and three red targets around them (one starts off screen). Its LocalScript prints what the game
  sees (camera yaw and pitch, the mouse deltas it received, where each target is in the view,
  each click and what it hit) to Studio's Output, which Studio also writes to its log file.
- `studio.mjs` opens the place in Studio (`-task EditFile -localPlaceFile`), fills the screen
  with the window (on Windows through `studio-win.ps1`, which refuses keys and clicks unless Studio
  is the foreground window and nothing else covers the point), starts the play test from the Test menu, and clicks into the view so Roblox
  captures the mouse. It then absorbs the one camera jump that capture causes and turns back to the
  starting view, so every run starts the same.
- `probes.mjs` drives the real MCP server with no model: how much of a relative move arrives, how
  far a turn goes per screenshot pixel, whether clicks register, and whether a target whose exact
  position is known can be hit in one move (with `mouse_move_relative`, and with `aim` when the
  server has it).
- `job.mjs` has Claude (`claude -p`, with only this server connected) shoot all three targets. A run
  passes when the game logged a hit on each.

## Results

2026-12-20, a Mac mini (macOS 27, 2560×1440 at 2x), Roblox Studio 0.751, Claude Sonnet 5.5. "Before"
is `origin/master` at 452ef47, "after" adds `aim` and the changes below.

### Probes (no model)

| | Before | After |
|---|---|---|
| Mouse deltas the game received | 1:1 for short moves | 1:1 |
| Long turn (2,623 counts) out and back | 44 counts lost on the way out, 22° off at the end | none lost, 0° off |
| Turn per screenshot pixel, `mouse_move_relative` | 0.87° | 0.87° (unchanged: raw motion) |
| Turn per screenshot pixel near the crosshair | 0.13° | 0.13° |
| One move at a target whose position is exactly known | 0/2 hit: overshoots about 7×, target ends 2,200 and 6,800 points away | with `aim`: 2/2 hit, 3 moves each, 1.1–2.0 s a call |
| Clicks registered (`left_click`, `run_sequence`) | 10/10, 10/10 | 10/10, 10/10 |
| Cursor marker in the screenshot | drawn about 60 px from the game's crosshair | left off while a game camera is being turned |

### Job: shoot all three targets (2 runs each)

| | Passed | Time | Calls | Screenshots | Shots | Cost |
|---|---|---|---|---|---|---|
| Before | 2/2 | 81.8 s (70.9, 92.6) | 32 (28, 36) | 14.5 | 5 | $0.239 |
| After | 2/2 | 26.3 s (28.3, 24.2) | 9 (9, 9) | 5 | 4 | $0.086 |

Before, the model found its way by trial: a turn, a screenshot to see how far it went, a smaller
turn, again, 11 to 14 turns for three targets. After, each target is one `aim` call that turns,
checks and fires. The targets stand still; a moving target would widen the gap, since the old way
needs a screenshot round trip (seconds) per correction while `aim` corrects locally in about a
quarter of a second.

### Windows probes (no model)

2026-12-20, a Windows 11 laptop (2560×1600 at 150%, "Enhance pointer precision" on), Roblox Studio,
same before and after builds.

| | Before | After |
|---|---|---|
| Mouse deltas the game received | 1.5× for a 25-count move, 1.01× for 492 (pointer acceleration) | same |
| Long turn (1,845 counts) out and back | 1,859 out, 1,859 back, 0° off | same |
| One move at a target whose position is exactly known | 0/2 hit: overshoots 5× and 19× | with `aim`: 2/2 hit, 2 moves each, 0.6–1.4 s a call |
| Clicks registered (`left_click`, `run_sequence`) | 10/10, 10/10 | 10/10, 10/10 |
| Cursor marker in the screenshot | at the game's crosshair (Roblox keeps the cursor there) | same |

With pointer acceleration on, Roblox reads the accelerated cursor motion, so how far a move turns
depends on how fast it is sent. `aim` learns the gain from what the screen shows, so it isn't thrown
off. The job with the model hasn't been run on Windows yet.

## What it found, and what changed

- **The turn per pixel was far too big.** `mouse_move_relative` sends screenshot pixels × the display
  scale as mouse counts, and Roblox turns 0.5° a count, so a move by the target's distance on the
  screenshot turned about 7 times too far. How far a count turns depends on the game and its
  sensitivity setting, and the angle to a point on screen isn't even proportional to its distance, so
  no fixed conversion fixes it. `aim` closes the loop locally instead: it cuts a colour patch around
  the target, moves, waits for the screen to show the move, finds the patch again, learns the counts
  per point, and corrects, up to six moves, then fires with `button`. The gain it learned is kept for
  the next aim.
- **The crosshair isn't where the cursor is.** Once Roblox has the mouse, the OS cursor stays
  wherever it was and is hidden, so the red cursor marker in screenshots pointed 60 px away from the
  game's real crosshair. Screenshots leave the marker off after `mouse_move_relative` or `aim`, until
  an absolute mouse action, and say so. `aim` finds the game's view by turning the camera a little
  and seeing which part of the screen changes, and uses its centre (or `start_coordinate` if given).
- **Grey wasn't enough.** In grey the red targets are as dark as the baseplate, and matching locked
  onto the floor's studs. `aim` asks the perception helper for colour (`thumb` with `rgb: true`, on
  macOS and Windows).
- **Captures lag the game by a few frames.** A turn reaches the screen 50–120 ms after the move, so
  `aim` waits for the screen to change rather than sleeping a fixed time.
- **The first mouse event after Roblox captures the mouse turns the camera** by the distance from
  the cursor to the view's centre (measured: 48°). `aim` sends a zero-length move first and refuses,
  asking for a new screenshot, if the view jumped.
- **Long relative moves lost counts on macOS** because each event's position drifted with the
  motion, off the screen on a long turn, and the cursor was left parked over another window, where
  the next click landed. Relative moves now keep the event's position where the cursor is and carry
  the motion only in the delta fields, which is all Roblox reads (checked: 2,625 of 2,625 counts
  both ways, against 2,595 to 2,610 when the position moved).

## Running it

Needs macOS or Windows, Roblox Studio installed and signed in (the first launch may ask to sign in, and macOS
may ask to let Studio find devices on the local network: allow it, the play test runs a local client
and server), the Claude Code CLI for `job.mjs`, and Accessibility and Screen Recording permission for
the terminal on macOS. On Windows it must run in the signed-in desktop session (not over SSH's
session 0), with nothing else covering Studio. It takes over the screen and won't start while Studio is open, since it kills Studio
between runs.

```sh
npm run build
node bench/fps/probes.mjs [--server dist/main.js] [--out DIR]
node bench/fps/job.mjs --reps 2 --label after [--server dist/main.js] [--model claude-sonnet-5-5] [--out DIR]
```

To compare against another build, copy its `dist` inside the repo (so its packages resolve) and pass
`--server path/to/main.js`.

Not covered yet: moving targets, the Roblox player (not Studio), and the job with the model on
Windows.
