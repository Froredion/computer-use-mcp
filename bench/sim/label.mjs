/* eslint-disable no-await-in-loop -- polls Studio's log step by step */
// Capture a self-labelled training set from the simulation place (label mode): open it in Roblox
// Studio, start a play test, and save a screenshot at each view the place's scripted camera visits,
// with the game's own ground truth (every tagged object's box, visibility and distance) in truth.txt.
//   node bench/sim/label.mjs OUT_DIR SEED VIEWS
// macOS only for now. Takes over the screen; kills Studio when done.
import {execFileSync, spawn} from 'node:child_process';
import {
	mkdirSync, readdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import sharp from 'sharp';
import {writePlace} from './place.mjs';

const out = resolve(process.argv[2] ?? 'sim-labels');
const seed = Number(process.argv[3] ?? 1);
const nviews = Number(process.argv[4] ?? 200);
mkdirSync(out, {recursive: true});
const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});
const sh = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000}).trim();
	} catch {
		return '';
	}
};

const osa = (s) => sh('osascript', ['-e', s]);
if (sh('pgrep', ['-x', 'RobloxStudio'])) {
	throw new Error('Roblox Studio is already running');
}

const place = writePlace(join(out, 'label.rbxlx'), {mode: 'label', seed, nviews});
const logDir = join(homedir(), 'Library', 'Logs', 'Roblox');
const since = Date.now();
spawn('/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio', ['-task', 'EditFile', '-localPlaceFile', place], {detached: true, stdio: 'ignore'}).unref();
let log;
for (let i = 0; i < 120 && !log; i++) {
	await sleep(1000);
	// Only a log created after this launch: the previous Studio's log can still be the newest one
	log = readdirSync(logDir).filter((f) => f.includes('Studio') && f.endsWith('.log')).map((f) => join(logDir, f))
		.filter((f) => statSync(f).birthtimeMs >= since)
		.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

if (!log) {
	throw new Error('Studio did not start');
}

let offset = 0;
const lines = () => {
	const t = readFileSync(log, 'utf8');
	const fresh = t.slice(offset).split('\n');
	offset = t.length;
	const errors = fresh.filter((l) => l.includes('CreatorError'));
	for (const e of errors) {
		console.error(e.slice(e.indexOf('CreatorError')));
	}

	return fresh.filter((l) => l.includes('CUBENCH ')).map((l) => l.slice(l.indexOf('CUBENCH ') + 8).trim());
};

const truth = [];
/** Each view's boxes, sent a few to a line before the view line */
const boxes = new Map();
let started = false;
/** The game view in logical points, from the calibration marks; the pointer is put inside it. */
let view;
const pointerAt = (x, y) => sh('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, 5, $.CGPointMake(${x}, ${y}), 0));`]);
async function findView(png) {
	const {data, info} = await sharp(png).raw().toBuffer({resolveWithObject: true});
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -1;
	let y1 = -1;
	for (let i = 0; i < info.width * info.height; i++) {
		const o = i * info.channels;
		if (data[o] > 230 && data[o + 1] < 40 && data[o + 2] > 230) {
			const x = i % info.width;
			const y = Math.floor(i / info.width);
			x0 = Math.min(x0, x);
			y0 = Math.min(y0, y);
			x1 = Math.max(x1, x);
			y1 = Math.max(y1, y);
		}
	}

	// Screenshot pixels are 2 a point on this Mac's display
	return x1 < 0
		? undefined
		: {
			x: x0 / 2, y: y0 / 2, w: (x1 - x0) / 2, h: (y1 - y0) / 2,
		};
}

let lastPress = 0;
const deadline = Date.now() + 300_000 + (nviews * 3000);
while (Date.now() < deadline) {
	for (const l of lines()) {
		console.log(l.slice(0, 140));
		started = true;
		if (l.startsWith('calib')) {
			await sleep(1200);
			sh('screencapture', ['-x', join(out, 'calib.png')]);
			view = await findView(join(out, 'calib.png'));
		} else if (l.startsWith('obj')) {
			const k = /k=(\d+)/.exec(l)[1];
			boxes.set(k, [...(boxes.get(k) ?? []), l.replace(/^obj k=\d+ /, '')]);
		} else if (l.startsWith('view')) {
			// Half the views with the game's own mouse pointer somewhere in them (a first-person game
			// draws it at the centre; the detector must learn it isn't anything), half with it outside
			const k0 = Number(/k=(\d+)/.exec(l)[1]);
			if (view && k0 % 2 === 0) {
				pointerAt(view.x + (view.w * (0.15 + (0.7 * Math.random()))), view.y + (view.h * (0.15 + (0.7 * Math.random()))));
			} else {
				pointerAt(5, 5);
			}

			await sleep(450);
			const k = /k=(\d+)/.exec(l)[1];
			sh('screencapture', ['-x', '-t', 'jpg', join(out, `view-${k}.jpg`)]);
			truth.push([l, ...(boxes.get(k) ?? [])].join(' '));
			writeFileSync(join(out, 'truth.txt'), `${truth.join('\n')}\n`);
		} else if (l.startsWith('done')) {
			sh('pkill', ['-9', '-x', 'RobloxStudio']);
			process.exit(0);
		}
	}

	if (!started && Date.now() - lastPress > 10_000 && Date.now() - since > 15_000) {
		osa('tell application "System Events" to set frontmost of process "RobloxStudio" to true');
		await sleep(400);
		osa('tell application "System Events" to tell process "RobloxStudio" to tell window 1\nset position to {0, 25}\nset size to {2560, 1415}\nend tell');
		await sleep(400);
		osa('tell application "System Events" to tell process "RobloxStudio" to click menu item "Test" of menu "Start Test Session" of menu item "Start Test Session" of menu "Test" of menu bar 1');
		lastPress = Date.now();
	}

	await sleep(200);
}

sh('pkill', ['-9', '-x', 'RobloxStudio']);
throw new Error('timed out');
