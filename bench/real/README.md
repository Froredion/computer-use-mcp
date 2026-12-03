# Real-screen benchmark (macOS)

The same GUI jobs done by Claude through the original screenshot-driven server (this repo at
`0c9d517`, the last commit before the fork) and through this one, on a real screen, timed end to
end. Each run is a fresh headless Claude Code session with only that server connected; the result
is checked by script (the answer, or the saved file), and the app is quit afterwards.

```sh
git worktree add --detach ../cu-bench-upstream 0c9d517   # then build it: npx tsc --project tsconfig.build.json
npm run build
node bench/real/run.mjs --upstream ../cu-bench-upstream/dist/main.js --reps 2
```

It drives this Mac's screen, and the baseline sends full screenshots to the model: run it only with
nothing private on screen. It refuses to start while any of its apps (Calculator, TextEdit, Safari,
System Settings) is running, since it quits them between runs.

## Results, 2026-12-03 (Sonnet 5.5, 2 runs per task and setup, all 24 passed)

| Task | Original server | Ours, empty memory | Ours, with memory |
| --- | --- | --- | --- |
| Calculator: 4821 × 37 | 6.5 s, 3 calls | 6.2 s, 2 calls | 6.8 s, 2 calls |
| TextEdit: type a note, save it via the Save dialog | 48.6 s, 29.5 calls | 18.9 s, 3.5 calls | 17.6 s, 5.5 calls |
| Safari: open example.com, follow its link | 14.8 s, 9.5 calls | 15.7 s, 2 calls* | 14.4 s, 1.5 calls* |
| System Settings: read the macOS version | 8.2 s, 4 calls | 6.7 s, 2 calls | 5.4 s, 1 call |
| **Average** | **19.5 s, 11.5 calls, 7 screenshots, $0.084** | **11.9 s, 2.4 calls, 0.3 screenshots, $0.036** | **11.1 s, 2.5 calls, 0 screenshots, $0.032** |

\* One run of each sat out a 15 s timeout: the model waited for "Example Domain" to go, but the next
page's heading "Example Domains" contains it; the run with memory then replayed that kept script.
The other runs took 6.6 s and 6.1 s. Fixed since: scripts with a failed or timed-out step are no
longer kept, and the timeout now names what still matches.
