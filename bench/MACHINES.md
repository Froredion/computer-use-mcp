# Bench machines

The two machines the benchmarks in this folder ran on ([real](real/README.md), [sim](sim/README.md),
[fps](fps/README.md), [work](work/README.md), and the Skydive, Opensky and BUA Dive comparisons). Each
result names the machine as "a Mac mini" or "a Windows 11 laptop"; this is what that means.

Read on 2026-12-28. Hardware hasn't changed since the first run; OS builds, app versions and Claude
Code update themselves, so a run from earlier in December may have used older versions. Where a
result's own README gives a version or setting for its run, that one wins.

## macOS: Mac mini

| | |
| --- | --- |
| Model | Mac mini, Mac18,5 |
| Chip | Apple M6: 12 CPU cores (2 Super, 4 Performance, 6 Efficiency), 12-core GPU, Metal 4 |
| Memory | 16 GB |
| Storage | 228 GB internal SSD (about 40 GB free) |
| OS | macOS 27.0 (26A425) |
| Display | one virtual 5120×2880 display, UI at 2560×1440 (2x), 60 Hz; no physical monitor |
| Power | mains; sleep and display sleep off (`caffeinate`), Low Power Mode off |
| Apps | Safari 27.0, Calculator 12.0, TextEdit 1.21, System Settings 1.0 |
| Software | Node.js 26.13.1, Claude Code 2.1.339 |
| Use | dedicated to this work: no one uses it as their own desktop, though other Claude sessions on it may share the screen (they take turns through a lock file) |

## Windows: ASUS ROG Zephyrus G16 laptop

| | |
| --- | --- |
| Model | ASUS ROG Zephyrus G16 (GU606AR) |
| CPU | Intel Core Ultra 9 386H, 16 cores, 16 threads |
| GPU | Intel Graphics (driving the display), NVIDIA GeForce RTX 5070 Ti Laptop GPU |
| Memory | 32 GB |
| Storage | 1 TB NVMe SSD (Sandisk SN5100S) |
| OS | Windows 11 Pro 26H2, build 26300.10251 |
| Display | built-in 2560×1600, 240 Hz. Its everyday scaling is 150%; the bench/real runs set it to 100% (see [Running it on Windows](real/README.md#running-it-on-windows)), the fps runs kept 150% |
| Power | mains, ASUS "Turbo" power plan |
| Apps | Edge 159.0.4402.78, Calculator 11.2607.0.0, Notepad 11.2609.11.0 |
| Software | Node.js 24.18.0 (nvm4w), Claude Code 2.1.330 |
| Use | a person's own laptop: other apps open during runs (browser, chat, music playing), not a clean desktop |

## Not recorded

The network the models were called over, and the load on the model
provider at the time, which moves timings at least as much as the machine does. Neither machine was
benchmarked for its own speed; with the model's turns taking seconds and actions milliseconds, the
hardware is rarely what a result measures.
