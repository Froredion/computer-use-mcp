// The bench's Skydive arm (macOS): the same jobs given to Skydive, the live computer-use mode of the ChatGPT
// Mac app, instead of an agent CLI. Skydive has no API and no final report, so a run is driven like a person
// would: a fresh session (Control+Space), the prompt pasted into its bar, Return, and then the job's own checker
// polled until it passes or time runs out. Answers are read off Skydive's own windows (its caption), by OCR of each
// window captured alone, so nothing the job's app shows behind them can count.
//
// Skydive ignores synthetic key events, so keys go through a virtual HID keyboard: the Karabiner
// DriverKit VirtualHIDDevice driver and its daemon, and a `vhid-key --serve FIFO` process (run as root) that presses
// the keys of each line written to the FIFO ("cmd+v", "return", "ctrl+space").
import {execFileSync, spawnSync} from 'node:child_process';
import {
	existsSync, mkdtempSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fifo = process.env.VHID_FIFO ?? '/tmp/vhid-keys';
const helper = join(tmpdir(), 'cu-bench-skydive-io');

const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

/** What's missing before Skydive runs can start, or undefined when all is there. Builds the helper. */
export function skydiveProblem() {
	if (process.platform !== 'darwin') {
		return 'Skydive is a mode of the ChatGPT Mac app: macOS only.';
	}

	if (!existsSync('/Applications/ChatGPT.app')) {
		return 'Needs the ChatGPT Mac app, signed in, with Skydive available.';
	}

	return helperProblem();
}

/** What's missing for the virtual keyboard and the window reader (shared with opensky.mjs). Builds the helper. */
export function helperProblem() {
	if (!existsSync(fifo) || !statSync(fifo).isFIFO() || !spawnSync('pgrep', ['-f', `vhid-key --serve ${fifo}`]).stdout.length) {
		return `Needs the virtual keyboard: the Karabiner VirtualHIDDevice daemon and \`sudo vhid-key --serve ${fifo}\` running.`;
	}

	const source = join(here, 'skydive-io.swift');
	if (!existsSync(helper) || statSync(helper).mtimeMs < statSync(source).mtimeMs) {
		const r = spawnSync('swiftc', ['-O', source, '-o', helper], {encoding: 'utf8'});
		if (r.status !== 0) {
			return `Couldn't build ${source}: ${r.stderr}`;
		}
	}

	return undefined;
}

/** Presses keys on the virtual keyboard: one line, keys separated by spaces. */
export function keys(line) {
	writeFileSync(fifo, `${line}\n`);
}

export function io(...args) {
	return execFileSync(helper, args, {encoding: 'utf8'});
}

/** An app's on-screen windows (Skydive's by default), each with the text in it, read by OCR of each window alone. */
export function windows(owner = 'Skydive') {
	const dir = mkdtempSync(join(tmpdir(), 'cu-skydive-'));
	try {
		return io('windows', owner).split('\n').filter(Boolean).map((l) => {
			const [id, x, y, w, h] = l.split(' ').map(Number);
			const png = join(dir, `${id}.png`);
			spawnSync('screencapture', ['-x', '-o', '-l', String(id), png]);
			const text = existsSync(png) ? io('ocr', png).split('\n').filter(Boolean) : [];
			return {
				id, x, y, w, h, text,
			};
		});
	} finally {
		// SKYDIVE_KEEP_CAPTURES=DIR keeps every capture, to see what OCR was given
		if (process.env.SKYDIVE_KEEP_CAPTURES) {
			spawnSync('cp', ['-R', dir, process.env.SKYDIVE_KEEP_CAPTURES]);
		}

		rmSync(dir, {recursive: true, force: true});
	}
}

const bar = (ws) => ws.find((w) => w.text.some((t) => /talk or type|press return/i.test(t)) || w.text.some((t) => t.startsWith('Use the') || t.startsWith('In ')));

function stopSkydive() {
	spawnSync('pkill', ['-f', 'Skydive.app/Contents/MacOS/Skydive']);
}

/** A fresh live session: the old one stopped, Control+Space, and its bar showing "Talk or type". */
async function freshSession() {
	stopSkydive();
	await sleep(1500);
	keys('ctrl+space');
	const until = Date.now() + 30_000;
	while (Date.now() < until) {
		const ws = windows();
		if (ws.some((w) => w.text.some((t) => /couldn.t open skydive/i.test(t)))) {
			return {error: 'Skydive couldn\'t open'};
		}

		const b = ws.find((w) => w.text.some((t) => /talk or type/i.test(t)));
		if (b) {
			return {bar: b};
		}

		// eslint-disable-next-line no-await-in-loop
		await sleep(500);
	}

	return {error: 'Skydive\'s live session didn\'t start in 30 s'};
}

/**
 * One job through Skydive. Time runs from Return to the capture in which the job's checker first passes. Captures
 * come about once a second (up to a few seconds apart while Skydive's full-screen overlay is up), so a time can read
 * that much long. evidence: where to save a screenshot of the moment it passed. Returns what run.mjs records.
 */
export async function runSkydive(task, {timeoutS = 240, evidence} = {}) {
	const events = [];
	// Skydive's own start (Control+Space until its bar is ready), reported apart so a like-for-like time can include it
	const tStart = Date.now();
	const session = await freshSession();
	const startMs = Date.now() - tStart;
	if (session.error) {
		return {
			pass: false, wallMs: 0, startMs, answer: '', events, infraError: session.error,
		};
	}

	// The prompt goes in through the clipboard (the virtual keyboard has no digits or punctuation)
	execFileSync('pbcopy', {input: task.prompt, env: {...process.env, LANG: 'en_US.UTF-8'}});
	const {x, y, w, h} = session.bar;
	io('click', String(Math.round(x + (w * 0.35))), String(Math.round(y + (h / 2))));
	await sleep(300);
	keys('cmd+a');
	await sleep(200);
	keys('cmd+v');
	await sleep(800);
	// The bar is the window the session opened in (its text is now the prompt, whatever that starts with)
	const ws0 = windows();
	const pasted = ws0.find((win) => win.id === session.bar.id) ?? bar(ws0);
	const firstWords = task.prompt.split(' ').slice(0, 3).join(' ');
	if (!pasted?.text.join(' ').includes(firstWords)) {
		stopSkydive();
		return {
			pass: false, wallMs: 0, startMs, answer: '', events, infraError: 'the prompt didn\'t land in Skydive\'s bar',
		};
	}

	const t0 = Date.now();
	keys('return');
	const seen = new Set();
	let pass = false;
	let passAt;
	while (Date.now() - t0 < timeoutS * 1000) {
		// The moment the windows are captured (reading them takes longer, up to a few seconds with the full-screen overlay)
		const t = Date.now() - t0;
		const ws = windows();
		// The bar still shows the prompt for a moment after Return; everything else Skydive shows is its own
		const lines = ws.flatMap((win) => win.text).filter((l) => !task.prompt.includes(l));
		for (const l of lines) {
			seen.add(l);
		}

		events.push({t, windows: ws.map(({id, x: wx, y: wy, w: ww, h: wh, text}) => ({id, rect: [wx, wy, ww, wh], text}))});
		try {
			// eslint-disable-next-line no-await-in-loop
			pass = Boolean(await task.check([...seen].join('\n')));
		} catch {
			pass = false;
		}

		if (pass) {
			passAt = t;
			if (evidence) {
				spawnSync('screencapture', ['-x', evidence]);
			}

			break;
		}

		// eslint-disable-next-line no-await-in-loop
		await sleep(300);
	}

	stopSkydive();
	return {
		pass, wallMs: passAt ?? Date.now() - t0, startMs, answer: [...seen].join(' | '), events, infraError: undefined,
	};
}
