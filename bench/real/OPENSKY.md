# Opensky: what we've observed

[Opensky](https://github.com/saadkamal/opensky) (MIT) is an open-source desktop agent modelled on Skydive: a bar
opened by a shortcut, with ChatGPT, an API key or a local model behind it. `bench/real` (`--agent opensky`) and
`bench/sim` (`--agent opensky`) run it on the same jobs as Skydive and our server; `opensky.mjs` says how it's driven.
These notes keep what we measured apart from what we only infer. Seen 2026-12-27/28, macOS 27.0, this Mac.

## Setup

- **Version:** 0.9.18 (released 2026-12-26), the signed, notarized `Opensky-0.9.18-mac-arm64.dmg` from the GitHub
  release, checked against its `SHA256SUMS` (Developer ID: Monstar Lab Pte Ltd, 5X6Q328GUD). Auto-update off
  (Settings → More → Updates), so every run is 0.9.18.
- **AI:** Use ChatGPT, through the Codex CLI already signed in on this Mac (ChatGPT Pro plan). Model GPT-6.1 Terra,
  the one setup picked ("Suggested"), Speed Normal. Records carry `model: gpt-6.1-terra`, `plan: chatgpt-pro`,
  `app_version: 0.9.18`.
- **Ask before: Never.** The default ("Only when it matters") asks before moving, sending or deleting, and an unanswered
  question means no after 24 s; Skydive asked nothing in its 29 runs, so this keeps the two comparable.
- Voice off (no microphone), shortcut ⌃⇧Space (its default ⌃Space is Skydive's). Accessibility and Screen Recording
  granted.

## How it's driven (same clock as Skydive)

A run quits Opensky, launches it again (launching shows the bar; hiding and reopening it brings back the previous
conversation, which lasts while its connection is open) and waits for "Ask Opensky…": that is `start_s`. The prompt is
pasted through the virtual HID keyboard, Return is t0, and the job's checker is polled on OCR of Opensky's own windows
(its answer shows in the bar, above "Ask a follow-up…") until it passes: `work_s` = `wall_s`, Return to pass, as for
Skydive. One difference in what that clock holds: Skydive connects before its bar takes a prompt (in its `start_s`),
Opensky connects after Return (in its `work_s`). "Connecting to ChatGPT" was on screen long enough to catch once,
1.2 s; mostly it was over before the first capture.

The run ends early on Opensky's own stops, which wait for a person: "That didn't work…", "Paused. The target
changed…", "Did that work? Opensky couldn't confirm…", "That action had no visible effect" (added during the bench,
so some earlier failed runs sat out the 240 s timeout instead; the outcome is the same). "Paused. You took over" (someone
else's input) is not scored, it's retried. Before each run the harness waits for 10 s with no input and no
`/tmp/cu-screen-busy`, and each record lists the apps seen in front (`front_apps`).

## Measured

**Speed and success** (seconds of work, Return to the answer on screen; mean and median over passing runs only;
Skydive and ours from `like4like/sky-*` and the figures in SKYDIVE.md, ours being Haiku 5.5 with the latest server):

| Job | Runs | Opensky passed | Opensky mean (median) | Skydive mean (median) | Ours, Haiku 5.5 mean (median) |
| --- | --- | --- | --- | --- | --- |
| T1 Calculator 4821 × 37 | 5 | 3/5 | 25.8 (24.3) | 19.0 (7.3) | 7.5 (7.8) |
| T2 TextEdit: save a note | 5 | 0/5 | – | 9.5 (10.0) | 11.5 (10.4) |
| T3 Safari: follow a link | 5 | 2/5 | 21.2 (21.2) | 12.2 (11.6) | 10.1 (8.4) |
| T4 Settings: macOS version | 5 | 3/5 | 12.0 (13.6) | 7.5 (7.0) | 3.8 (3.4) |
| H1 Finder: rename a file (held out) | 3 | 0/3 | – | 5.0 (4.9) | 5.7 (5.8) |
| H2 Safari: fill a form (held out) | 3 | 0/3 | – | 13.5 (13.4) | 7.4 (7.3) |
| H3 Settings: Appearance (held out) | 3 | 2/3 | 34.3 (34.3) | 9.3 (9.3) | 6.0 (5.9) |

10 of 29 passed (Skydive 29 of 29, ours 29 of 29). One more run (T1) didn't count: the paste missed the bar right
after launch, so the bench retried it; the harness now pastes again before giving up.

**Roblox** (`bench/sim`, seeds 201–203, one run each): 0 of 3, nothing picked up. Seed 201 paused at 65.8 s ("That
action had no visible effect") and seed 203 at 26.3 s (the same); seed 202 stopped at 12.9 s ("The target changed").
Session start 1.8–2.6 s. Skydive delivered 3 of 3 (77.2, 48, 35 s); ours with Sonnet 5.5 39.1, 29.4, 27.9 s.

**Session start:** 1.1–1.3 s from launch to a bar that takes a prompt (Skydive 6.1–7.7 s, but its connection is in
that; see above).

**Pace:** its first click or key came 4.2–42.4 s after Return (median 12.9 s, 14 runs where it was caught). Between
actions the bar showed "Checking the result" for 2–6 s each time.

**How the 19 failures ended** (all in runs where no one else touched the screen):
- 8: it paused itself, "The target changed. Ask again." (all 5 T2 runs, 3 T3), 10–50 s in. A control (4 T3 runs with
  captures 10 s apart instead of 0.3 s) paused the same way in 2 of 4, so the bench's captures aren't the cause.
- 6: "That didn't work. The AI sent something Opensky can't use" (5: T1, T4 ×2, H2, H3) or "Opensky can't do one of
  these steps" (1: T1), 7–55 s in.
- 2: "Did that work? Opensky couldn't confirm the result. It stopped to avoid a second click." (H1, H2).
- 2: H1, it renamed the file to `final-report.txt.txt` (Finder hides extensions here; Skydive and ours worked with the
  same setting) and answered "Renamed 'draft-report.txt' to final-report.txt", about 10 s in.
- 1: H2, it filled the form correctly but answered "CU-EELJ" for the page's "CU-EEJL".

**Other apps:** Chrome (left open on this screen, as for the other arms) came to the front in 7 of 29 runs (T1 ×3,
H1, H3 ×3) without Opensky's "You took over" pause; in the H3 run checked, it pressed keys only while System Settings
was in front. The prompt says to work only in the job's app.

**Input and output:** it takes the pasted prompt and Return from the virtual HID keyboard (we didn't try synthetic
keys); its answer is text in its bar, read by OCR, sometimes with Markdown marks (`**CU-EELJ**`). It has no API.

## Inferred, not verified

- **Chrome coming forward:** its own clicks landing on a Chrome window behind the job's app, not someone else's input
  (Opensky pauses on other people's clicks and keys, and didn't).
- **Why it stops so often:** Opensky checks before each step that the target still looks as it did in the picture the
  model decided from (its SECURITY.md) and stops when it doesn't, or when the model's reply doesn't fit its action
  format. With GPT-6.1 Terra through ChatGPT/Codex on this 5K screen, those checks ended 16 of 29 runs. A different
  model or connection (Gemini Live, an API key) might behave differently; we ran only the default for a ChatGPT sign-in.
- **Speed:** a screenshot per step, then "Checking the result" between steps, fits its README (screenshots on demand,
  not a video stream like Skydive), and would explain being slower than Skydive where it succeeds.
