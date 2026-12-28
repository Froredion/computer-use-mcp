// The bench's Opensky arm (macOS): the same jobs given to Opensky (github.com/saadkamal/opensky, an open-source
// desktop agent modelled on Skydive), driven exactly like the Skydive arm (skydive.mjs) so the two read on one clock:
// a fresh session, the prompt pasted into its bar, Return (t0), then the job's own checker polled on OCR of Opensky's
// own windows until it passes or time runs out. Its answer shows in the bar itself, above "Ask a follow-up...".
//
// A fresh session is a relaunch: Opensky keeps the conversation while its connection is open, and hiding and
// reopening the bar brings the last answer back. Launching it opens the bar by itself, so the shortcut isn't needed
// (pressing it then would hide the bar). Unlike Skydive, it connects to ChatGPT only on the first request, after
// Return, so that time ("Connecting to ChatGPT" in the bar) is inside its work_s; it's also reported as connectMs.
//
// Keys go through the same virtual HID keyboard as Skydive's, though Opensky may take synthetic ones: one input path
// for both arms. Settings the bench expects (OPENSKY.md): ChatGPT sign-in, Ask before: Never, updates off.
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {
	helperProblem, io, keys, windows,
} from './skydive.mjs';

const app = '/Applications/Opensky.app';
const owner = 'Opensky';

const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

/** What's missing before Opensky runs can start, or undefined when all is there. Builds the helper. */
export function openskyProblem() {
	if (process.platform !== 'darwin') {
		return 'The Opensky arm drives the Mac app: macOS only.';
	}

	if (!existsSync(app)) {
		return `Needs Opensky installed at ${app}, set up with an AI (see bench/real/OPENSKY.md).`;
	}

	return helperProblem();
}

/** The version of the installed app, for the records. */
export function openskyVersion() {
	try {
		return execFileSync('defaults', ['read', `${app}/Contents/Info.plist`, 'CFBundleShortVersionString'], {encoding: 'utf8'}).trim();
	} catch {
		return undefined;
	}
}

const running = () => spawnSync('pgrep', ['-x', owner]).stdout.length > 0;

async function stopOpensky() {
	spawnSync('pkill', ['-TERM', '-x', owner]);
	for (let i = 0; i < 20 && running(); i++) {
		// eslint-disable-next-line no-await-in-loop
		await sleep(250);
	}

	if (running()) {
		spawnSync('pkill', ['-KILL', '-x', owner]);
		await sleep(500);
	}
}

// The bar's own words, never part of an answer
const chrome = /^(ask opensky|ask a follow-up|connecting to chatgpt|thinking|checking the result|answering|clicking|typing|working|looking|stop)\b/i;

/** A fresh session: Opensky quit, launched again, and its bar showing "Ask Opensky...". */
async function freshSession() {
	await stopOpensky();
	spawnSync('open', ['-a', app]);
	const until = Date.now() + 30_000;
	while (Date.now() < until) {
		const b = windows(owner).find((w) => w.text.some((t) => /ask opensky/i.test(t)));
		if (b) {
			return {bar: b};
		}

		// eslint-disable-next-line no-await-in-loop
		await sleep(300);
	}

	return {error: 'Opensky\'s bar didn\'t show "Ask Opensky" within 30 s of launching it'};
}

/** The app in front (its name), to tell afterwards whether something else took the screen during a run. */
function frontApp() {
	const asn = spawnSync('lsappinfo', ['front'], {encoding: 'utf8'}).stdout.trim();
	const m = /"([^"]+)"/.exec(spawnSync('lsappinfo', ['info', '-only', 'name', asn], {encoding: 'utf8'}).stdout);
	return m?.[1] ?? '?';
}

/** Seconds since the last mouse or key input from anyone (the HID system's idle time). */
function idleS() {
	const m = /"HIDIdleTime" = (\d+)/.exec(spawnSync('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], {encoding: 'utf8'}).stdout);
	return m ? Number(m[1]) / 1e9 : Infinity;
}

/**
 * The screen is shared with other sessions: wait (up to 20 min) until none holds /tmp/cu-screen-busy and nobody has
 * touched the mouse or keyboard for 10 s, so a run doesn't start while someone else is driving. Returns ms waited.
 */
async function waitForQuietScreen() {
	const t = Date.now();
	while (Date.now() - t < 20 * 60_000 && (existsSync('/tmp/cu-screen-busy') || idleS() < 10)) {
		// eslint-disable-next-line no-await-in-loop
		await sleep(2000);
	}

	return Date.now() - t;
}

// Opensky's own give-up message ("That didn't work. The AI sent something Opensky can't use..."): the run ends there
// and its own pause when a target moved under it ("Paused. The target changed. Ask again."), which waits for a person
// and "Did that work? Opensky couldn't confirm the result. It stopped to avoid a second click."
// and any other pause that waits for a person to press "Carry on" ("That action had no visible effect.")
const gaveUp = /that didn.t work|target changed|ask again|couldn.t confirm the result|no visible effect|carry on/i;

// Opensky pauses when someone else moves the mouse or types ("Paused. You took over."): that run measured nothing
const tookOver = /you took over/i;

const words = (s) => s.toLowerCase().replaceAll(/[^a-z\d]+/g, ' ').trim();

/**
 * One job through Opensky, on Skydive's clock: Return to the capture in which the job's checker first passes.
 * Returns what run.mjs records, plus connectMs (Return until "Connecting to ChatGPT" left the bar).
 */
export async function runOpensky(task, {timeoutS = 240, evidence} = {}) {
	const events = [];
	const waitedMs = await waitForQuietScreen();
	const tStart = Date.now();
	const session = await freshSession();
	const startMs = Date.now() - tStart;
	if (session.error) {
		await stopOpensky();
		return {
			pass: false, wallMs: 0, startMs, waitedMs, answer: '', events, infraError: session.error,
		};
	}

	execFileSync('pbcopy', {input: task.prompt, env: {...process.env, LANG: 'en_US.UTF-8'}});
	const {x, y, w, h} = session.bar;
	const promptWords = new Set(words(task.prompt).split(' '));
	let shown = [];
	// The bar is narrow: it shows the end of a long prompt, and OCR may misread a word at its edge, so the check is
	// that most of what it shows are the prompt's words. Right after launch a paste sometimes misses the field (the bar
	// still says "Ask Opensky"): click and paste again, a little slower, before giving up. All of this is before t0.
	const landed = () => shown.length >= 3 && shown.filter((wd) => promptWords.has(wd)).length >= shown.length * 0.7;
	for (let attempt = 0; attempt < 3 && !landed(); attempt++) {
		io('click', String(Math.round(x + (w * 0.55))), String(Math.round(y + (h / 2))));
		// eslint-disable-next-line no-await-in-loop
		await sleep(300 + (attempt * 400));
		keys('cmd+a');
		// eslint-disable-next-line no-await-in-loop
		await sleep(200);
		keys('cmd+v');
		// eslint-disable-next-line no-await-in-loop
		await sleep(800);
		shown = words((windows(owner).find((win) => win.id === session.bar.id)?.text ?? []).join(' ')).split(' ').filter(Boolean);
	}

	if (!landed()) {
		await stopOpensky();
		return {
			pass: false, wallMs: 0, startMs, waitedMs, answer: '', events, infraError: `the prompt didn't land in Opensky's bar (it showed "${shown.join(' ')}")`,
		};
	}

	const t0 = Date.now();
	keys('return');
	const seen = new Set();
	let pass = false;
	let passAt;
	let connectMs;
	let wasConnecting = false;
	let appError;
	const fronts = new Set();
	while (Date.now() - t0 < timeoutS * 1000) {
		const t = Date.now() - t0;
		const ws = windows(owner);
		const all = ws.flatMap((win) => win.text);
		const front = frontApp();
		fronts.add(front);
		const connecting = all.some((l) => /connecting/i.test(l));
		wasConnecting ||= connecting;
		if (wasConnecting && !connecting && connectMs === undefined) {
			connectMs = t;
		}

		// The bar still shows the prompt for a moment after Return; its own words aren't answers either
		for (const l of all.filter((l) => !task.prompt.includes(l) && !chrome.test(l.trim()))) {
			seen.add(l);
		}

		events.push({t, front, windows: ws.map(({id, x: wx, y: wy, w: ww, h: wh, text}) => ({id, rect: [wx, wy, ww, wh], text}))});
		try {
			// eslint-disable-next-line no-await-in-loop
			pass = Boolean(await task.check([...seen].join('\n')));
		} catch {
			pass = false;
		}

		if (!pass && all.some((l) => tookOver.test(l))) {
			// eslint-disable-next-line no-await-in-loop
			await stopOpensky();
			return {
				pass: false, wallMs: t, startMs, waitedMs, frontApps: [...fronts], answer: [...seen].join(' | '), events,
				infraError: `someone else used the screen: Opensky paused ("You took over"); apps in front: ${[...fronts].join(', ')}`,
			};
		}

		if (!pass && all.some((l) => gaveUp.test(l))) {
			appError = all.join(' ').replace(/^.*?(that didn.t work|paused|did that work)/i, '$1').slice(0, 200);
			break;
		}

		if (pass) {
			passAt = t;
			if (evidence) {
				spawnSync('screencapture', ['-x', evidence]);
			}

			break;
		}

		// OPENSKY_POLL_MS: a slower poll, only to check that the bench's captures don't disturb Opensky (OPENSKY.md)
		// eslint-disable-next-line no-await-in-loop
		await sleep(Number(process.env.OPENSKY_POLL_MS ?? 300));
	}

	await stopOpensky();
	return {
		pass, wallMs: passAt ?? Date.now() - t0, startMs, waitedMs, connectMs, appError, frontApps: [...fronts], answer: [...seen].join(' | '), events, infraError: undefined,
	};
}
