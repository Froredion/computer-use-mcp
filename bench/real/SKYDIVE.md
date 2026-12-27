# Skydive: what we've observed

Skydive is the live computer-use mode of the ChatGPT Mac app. `bench/real` (`--agent skydive`) and `bench/sim`
(`--agent skydive`) run it on the same jobs as our server; `skydive.mjs` says how it's driven. These notes keep
what we measured apart from what we only infer. Dates are when each was seen (macOS 27.0, December 2026).

## Measured

**Speed** (2026-12-27, the same session as ours; seconds of work, from Return to its answer on screen, its
session start not counted; ours on the same clock, see `run.mjs` `splitClock`):

| Job | Runs | Skydive mean (median) | Ours, Haiku 5.5 | Ours, Gemini Helium Low (`agy`, 3 runs) |
| --- | --- | --- | --- | --- |
| T1 Calculator 4821 × 37 | 5 | 19.0 (7.3) | 7.5 | 13.8 |
| T2 TextEdit: save a note | 5 | 9.5 (10.0) | 11.5 (10.4) | 11.1 |
| T3 Safari: follow a link | 5 | 12.2 (11.6) | 10.1 | 23.2 |
| T4 Settings: macOS version | 5 | 7.5 (7.0) | 3.8 | 8.8 |
| H1 Finder: rename a file (held out) | 3 | 5.0 (4.9) | 5.7 | 12.8 |
| H2 Safari: fill a form (held out) | 3 | 13.5 (13.4) | 7.4 | 15.4 |
| H3 Settings: Appearance (held out) | 3 | 9.3 (9.3) | 6.0 | 14.5 |

All 29 of its runs passed. Gemini Helium Low (2026-12-27, `--agent agy`, through the Antigravity
CLI; the model BUA Dive is tuned for) passed 21 of 21 but was slower than Haiku on six jobs and level on T2:
a median 2.5 s a model turn, 4.7 turns a run for 1.9 calls. Part of that is `agy`, not the model: it loads an
MCP tool lazily, reading the tool's cached schema first, which costs about a turn (2.5 s) before the first call. Roblox (`bench/sim`, seeds 201–203, 2026-12-27): 3 of 3 delivered, 77.2, 48 and 35 s
plus 6.6–7.7 s of session start. Ours on the same layouts (2026-12-27, `walk_to` with the `model3` detector,
which was trained on the game's own labels, an advantage Skydive doesn't have): Sonnet 5.5 39.1, 29.4 and
27.9 s, 2–3 calls, the whole errand in one `run_script`; Haiku 5.5 184.9, 157.1 and 48 s. Earlier Sonnet runs
took 49.2, 46.8 and 44.4 s (2026-12-21), and a batch with a since-dropped `walk_to` change 42.3, 169.2 s and a
fail, so three runs a layout are noisy.

**Session start:** 6.1–7.7 s from Control+Space to a bar that takes a prompt, about 3 s of it its own
spinner. Each job here starts a new session; a person reusing one would pay it once.

**Pace:** in frame-by-frame recordings it waited 4.6–5.6 s after the prompt before its first action, then
acted quickly: the valid Calculator runs took 6.2 and 6.6 s of work. In Roblox it reached each place in about
one walk, without overshooting.

**Mistakes:**
- T1: one run answered "4,821 × 37 = 179,377" at 6.3 s and corrected it to 178,377 only at 65.8 s (it passed
  on the bench's check, which waits for the right number; a stricter check would fail it).
- T1, before the bench cleared Calculator between runs: it read the previous run's result off the display
  and answered without calculating.
- H1: it opened the renamed file in TextEdit and left TextEdit running, although the prompt says to work
  only in Finder and leave other windows alone. The check (the file's name) passed.

**Input and output:**
- It ignores synthetic key events. Its bar never becomes the key window, so keys from our tool, System
  Events or a CGEvent at the HID tap don't reach it; paste and setting the field's value do, but only a
  virtual HID keyboard (Karabiner's DriverKit driver) submits. 2 of 31 runs on 2026-12-27 started with the
  prompt not in its bar (the bench retries those).
- It has no API and no final report: answers appear as a caption in a full-screen transparent overlay, read
  by OCR.
- A macOS permission dialog over the screen blocked it (the removable-volume dialog Studio raised, 2026-12-27);
  it doesn't dismiss system dialogs.

## Inferred, not verified

- **How it sees and acts**, from strings in the app's binary: LiveKit WebRTC with H.264 video, the model
  getting pictures at a set cadence within a video budget, and replying with short text commands (move,
  click, scroll, sleep, wait; several per reply), plus an inspect command and an accessibility diff with a
  line budget. It runs on a bundled Codex CLI and hands app control to a helper named "Codex Computer Use".
- **Which model:** secondary sources say GPT-6.1 Terra. It may route a job to a model that suits it (a
  first-person game, say, to a different one than a quick app job); we haven't been able to check this from
  outside. Compare our best setup per job with it, not one fixed model.
