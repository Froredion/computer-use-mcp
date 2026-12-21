#!/bin/zsh
# Claude boxes the objects in several frames (12 is a good batch) in one claude -p call. usage: label.sh OUT.json frame.jpg...
out=$1; shift
list=$(for f in "$@"; do echo "- $f"; done)
P="Read each of these images (frames of a first-person Roblox game, 1280x590 pixels each):
$list
In each, find every visible object of these kinds, however small or far, and give its bounding box in pixels of that 1280x590 image (left, top, right, bottom; the whole object, tight):
- package: a brown cardboard box with tape (the things to pick up). Wooden crates (planks) and red barrels are NOT packages.
- counter: a market stall / drop-off counter.
- person: a Roblox character.
Answer with JSON only: an object keyed by the image's file name (without folder), each an array like [{\"class\": \"package\", \"box\": [600, 280, 680, 330]}]. No other text."
claude -p "$P" --model claude-sonnet-5-5 --tools Read --allowedTools Read --setting-sources project --no-session-persistence --output-format json > $out 2>/dev/null
