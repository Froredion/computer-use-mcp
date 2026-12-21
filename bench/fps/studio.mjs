/* eslint-disable no-await-in-loop -- polls a running game step by step */
// Roblox Studio control for the first-person benchmark (macOS and Windows): open the generated
// place, start a play test, read what the place's LocalScript prints (lines "CUBENCH ...", which
// Studio writes to its log file), and quit Studio again without a save prompt. On Windows the
// window and input work goes through studio-win.ps1, which refuses keys and clicks unless Studio is
// the foreground window.
import {execFileSync, spawn} from 'node:child_process';
import {
	existsSync, readdirSync, readFileSync, statSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {writePlace} from './place.mjs';

const windows = process.platform === 'win32';
const logDir = windows
	? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Roblox', 'logs')
	: join(homedir(), 'Library', 'Logs', 'Roblox');
const winScript = join(dirname(fileURLToPath(import.meta.url)), 'studio-win.ps1');
/**
 * Run a studio-win.ps1 command; '' on failure (a refusal prints why and exits 3). The arguments go
 * by name with a colon (-A:-40): under -File, a bare -40 is taken for a parameter name and dropped.
 */
const win = (command, a, b) => sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', winScript, command, ...(a === undefined ? [] : [`-A:${a}`]), ...(b === undefined ? [] : [`-B:${b}`])]);
const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

const sh = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {
			encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, windowsHide: true,
		}).trim();
	} catch {
		return '';
	}
};

export const studioRunning = () => (windows ? win('running') === '1' : Boolean(sh('pgrep', ['-x', 'RobloxStudio'])));

export function quitStudio() {
	// Killed rather than asked to quit: the place is generated, and a quit would ask to save it
	if (windows) {
		win('quit');
	} else {
		sh('pkill', ['-9', '-x', 'RobloxStudio']);
	}
}

/** Physical pixels per point of Roblox's viewport units, when they're physical (Windows, scaled displays). */
export function pixelRatio(logicalWidth) {
	return windows ? Number(win('ratio')) / logicalWidth : 2;
}

const osa = (script) => sh('osascript', ['-e', script]);
// Through System Events: Studio itself doesn't answer Apple events while it's loading, and a
// `tell application "RobloxStudio"` then blocks for two minutes
const activate = () => (windows ? win('front') : osa('tell application "System Events" to set frontmost of process "RobloxStudio" to true'));
/** Fill the screen with Studio's window, so the game view is big and in a known place. */
const fillScreen = () => (windows ? undefined : osa('tell application "System Events" to tell process "RobloxStudio" to tell window 1\nset position to {0, 25}\nset size to {2560, 1415}\nend tell'));

/** A left click at the centre of Studio's window, which is inside the game view. */
function clickViewCentre() {
	if (windows) {
		activate();
		return win('click');
	}

	const js = `ObjC.import('CoreGraphics');
const se = Application('System Events').processes.byName('RobloxStudio').windows[0];
const [x, y] = se.position(); const [w, h] = se.size();
const p = $.CGPointMake(x + (w / 2), y + (h / 2));
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, 5, p, 0));
delay(0.1);
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, 1, p, 0));
delay(0.06);
$.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, 2, p, 0));`;
	sh('osascript', ['-l', 'JavaScript', '-e', js]);
}

/** The camera's view when the play test starts (the spawn faces -Z, the camera tilts down 15°). */
export const startView = {yaw: 0, pitch: -15};

/** One mouse-moved event carrying (dx, dy) in its delta fields, which is what Roblox reads. */
function nudge(dx, dy) {
	if (windows) {
		win('nudge', Math.round(dx), Math.round(dy));
		return;
	}

	sh('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); const l = $.CGEventGetLocation($.CGEventCreate(null)); const e = $.CGEventCreateMouseEvent(null, 5, l, 0); $.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaX, ${Math.round(dx)}); $.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaY, ${Math.round(dy)}); $.CGEventPost($.kCGHIDEventTap, e);`]);
}

const wrapDeg = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

/** Test → Start Test Session → Test (Play, F5), through the menu: F5 is lost when a panel or a notification has focus. */
const pressPlay = () => (windows ? win('play') : osa('tell application "System Events" to tell process "RobloxStudio" to click menu item "Test" of menu "Start Test Session" of menu item "Start Test Session" of menu "Test" of menu bar 1\nreturn "ok"') || osa('tell application "System Events" to key code 96'));

/** Parse "key=value" pairs; target entries become {x, y, on, hit}. */
export function parseLine(line) {
	const i = line.indexOf('CUBENCH ');
	if (i < 0) {
		return undefined;
	}

	const [kind, ...pairs] = line.slice(i + 8).trim().split(/\s+/);
	const rec = {kind};
	for (const pair of pairs) {
		const [k, v] = pair.split('=');
		if (/^T\d+$/.test(k)) {
			const [x, y, on, hit] = v.split(',').map(Number);
			rec.targets ??= {};
			rec.targets[k] = {
				x, y, on: on === 1, hit: hit === 1,
			};
		} else if (k === 'mouse') {
			const [x, y] = v.split(',').map(Number);
			rec.mouse = {x, y};
		} else if (k === 'vp') {
			const [w, h] = v.split('x').map(Number);
			rec.vp = {w, h};
		} else {
			rec[k] = Number.isNaN(Number(v)) ? v : Number(v);
		}
	}

	return rec;
}

/** The log of the Studio process started after `since` (ms). */
function findLog(since) {
	if (!existsSync(logDir)) {
		return undefined;
	}

	return readdirSync(logDir)
		.filter((f) => f.includes('Studio') && f.endsWith('.log'))
		.map((f) => join(logDir, f))
		// Created since, not merely written since: a Studio killed just before still flushes its own log,
		// and reading that one takes the last game's state (its "ready", its score) for this one's
		.filter((f) => statSync(f).birthtimeMs >= since)
		.sort((a, b) => statSync(b).birthtimeMs - statSync(a).birthtimeMs)[0];
}

/**
 * Whether the game has really captured the mouse: MouseBehavior says LockCenter from the start,
 * but Roblox only holds the mouse at the view's centre once the view has been clicked.
 */
export const captured = (state) => Boolean(state?.mouse && state.lock === 1
	&& Math.abs(state.mouse.x - (state.vp.w / 2)) <= 2 && Math.abs(state.mouse.y - (state.vp.h / 2)) <= 2);

export class Game {
	constructor(log) {
		this.log = log;
		this.offset = 0;
		this.records = [];
	}

	/** Read new CUBENCH lines from the log; returns everything seen so far. */
	poll() {
		const text = readFileSync(this.log, 'utf8');
		const fresh = text.slice(this.offset);
		const cut = fresh.lastIndexOf('\n');
		if (cut < 0) {
			return this.records;
		}

		this.offset += cut + 1;
		for (const line of fresh.slice(0, cut).split('\n')) {
			const rec = parseLine(line);
			if (rec) {
				this.records.push(rec);
			}
		}

		return this.records;
	}

	last(kind) {
		return this.poll().findLast((r) => r.kind === kind);
	}

	/** Wait until the game's state has stopped changing for `stillMs`, then return it. */
	async settled(stillMs = 300, timeoutMs = 5000) {
		const start = Date.now();
		let count = this.poll().length;
		let changedAt = Date.now();
		while (Date.now() - start < timeoutMs) {
			await sleep(50);
			const n = this.poll().length;
			if (n !== count) {
				count = n;
				changedAt = Date.now();
			} else if (Date.now() - changedAt >= stillMs) {
				break;
			}
		}

		return this.last('state');
	}

	/**
	 * Turn the camera to a yaw/pitch, closed loop on what the game reports, with raw mouse events
	 * (not through the server under test). +dx turns right (yaw falls), +dy looks down.
	 */
	async face(view, degPerCount = 0.5) {
		let rate = degPerCount;
		let st = await this.settled();
		for (let i = 0; i < 8; i++) {
			const dYaw = wrapDeg(view.yaw - st.yaw);
			const dPitch = view.pitch - st.pitch;
			if (Math.abs(dYaw) < 0.3 && Math.abs(dPitch) < 0.3) {
				return st;
			}

			const cx = Math.round(-dYaw / rate);
			const cy = Math.round(-dPitch / rate);
			nudge(cx, cy);
			const next = await this.settled();
			if (next.n === st.n && (cx !== 0 || cy !== 0)) {
				console.error(`face: the game saw no mouse input for a nudge of ${cx},${cy} (lock=${next.lock}, mouse=${next.mouse.x},${next.mouse.y})`);
			}

			// Learn the turn per count from what happened (games and platforms differ)
			const turned = Math.abs(wrapDeg(next.yaw - st.yaw));
			if (Math.abs(cx) >= 4 && turned > 0.5) {
				rate = turned / Math.abs(cx);
			}

			st = next;
		}

		return st;
	}

	clicks(sinceIndex = 0) {
		return this.poll().slice(sinceIndex).filter((r) => r.kind === 'click');
	}

	/** Names of the targets hit so far. */
	hits() {
		return [...new Set(this.poll().filter((r) => r.kind === 'click' && r.hit !== 'none').map((r) => r.hit))];
	}
}

/**
 * Open a fresh copy of the place in Studio and start a play test. Resolves once the place's script
 * reports ready. Studio must not be running already (the bench kills it afterwards). `write` writes
 * the place (default: this bench's); its LocalScript must print the same "ready" and "state" lines.
 */
export async function startGame(placePath, {timeoutMs = 180_000, write = writePlace} = {}) {
	write(placePath);
	const since = Date.now() - 1000;
	// `open -a RobloxStudio file` only starts Studio; these arguments open the file
	if (windows) {
		win('launch', placePath);
	} else {
		spawn('/Applications/RobloxStudio.app/Contents/MacOS/RobloxStudio', ['-task', 'EditFile', '-localPlaceFile', placePath], {detached: true, stdio: 'ignore'}).unref();
	}

	const deadline = Date.now() + timeoutMs;
	let log;
	while (!log && Date.now() < deadline) {
		await sleep(1000);
		log = findLog(since);
	}

	if (!log) {
		throw new Error('Roblox Studio did not start (no new log file)');
	}

	const game = new Game(log);
	// Press Play until the script says it's running: Studio ignores F5 until the place has loaded
	let lastPress = 0;
	while (Date.now() < deadline) {
		if (game.last('ready')) {
			await sleep(1500);
			// Click into the game view, as a player would: Roblox only locks the mouse (first person) once it has focus
			for (let i = 0; i < 5 && !captured(game.last('state')); i++) {
				clickViewCentre();
				await sleep(800);
				await game.settled();
			}

			if (!captured(game.last('state'))) {
				throw new Error('The game did not lock the mouse after clicking into it');
			}

			// The first mouse event after Roblox captures the mouse is measured from the cursor to the view's
			// centre, so it turns the camera once: absorb it, then turn back to the place's starting view
			nudge(0, 0);
			await game.settled();
			await game.face(startView);
			game.start = await game.settled();
			return game;
		}

		if (Date.now() - lastPress > 8000 && readFileSync(log, 'utf8').length > 0) {
			await sleep(lastPress === 0 ? 6000 : 0);
			activate();
			await sleep(500);
			fillScreen();
			await sleep(500);
			pressPlay();
			lastPress = Date.now();
		}

		await sleep(500);
	}

	throw new Error(`The play test did not start within ${timeoutMs / 1000} s (log: ${log})`);
}
