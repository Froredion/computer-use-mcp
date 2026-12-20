import {spawn} from 'node:child_process';
import {Key} from '@nut-tree-fork/nut-js';
import {macKeyCode} from './macKeyCodes.js';
import type {CompiledSequence, SequenceResult} from './sequence.js';

/*
 * macOS player for run_sequence: one osascript (JavaScript for Automation) process gets the whole
 * time-sorted event list and posts it as CGEvents, so timing doesn't depend on Node or on spawning
 * a process per event. Like pointer.ts, every mouse move carries real delta fields and becomes a
 * drag event while a button is held. Don't CFRelease anything here: JXA owns these objects, and
 * releasing them double-frees and crashes osascript.
 *
 * Timing: on macOS every sleep JXA can reach (NSThread sleep, run loops, NSCondition) is subject
 * to timer coalescing, which was measured oversleeping by up to ~64 ms. So the script sleeps only
 * until `spin` ms before each event and busy-waits the rest. That keeps drift to about a
 * millisecond, at the cost of one busy core while events are close together.
 *
 * Encoded events: [t, 'k', keycode, down] | [t, 'c', utf16units, down] | [t, 'b', button, down, clicks]
 *   | [t, 'm', seg, x, y, e] | [t, 'r', dx, dy] | [t, 's', dx, dy]
 */
const macSequenceScript = `
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run(argv) {
	const p = JSON.parse(argv[0]);
	const info = $.NSProcessInfo.processInfo;
	const now = () => info.systemUptime * 1000;
	const B = {left: 0, right: 1, middle: 2};
	const DOWN = {left: 1, right: 3, middle: 25};
	const UP = {left: 2, right: 4, middle: 26};
	const DRAG = {left: 6, right: 7, middle: 27};
	// Modifier keycode -> its flag bits (device-independent | left/right device bit)
	const MOD = {56: 0x20002, 60: 0x20004, 59: 0x40001, 62: 0x42000, 58: 0x80020, 61: 0x80040, 55: 0x100008, 54: 0x100010, 63: 0x800000};
	const keys = [];
	const held = {};
	const ours = {};
	for (const b of Object.keys(B)) held[b] = $.CGEventSourceButtonState(0, B[b]);
	const flags = () => keys.reduce((f, k) => f | (MOD[k] || 0), 0);
	const start = $.CGEventGetLocation($.CGEventCreate(null));
	let cur = {x: Math.round(start.x), y: Math.round(start.y)};
	// Set flags explicitly: otherwise a synthetic event can carry a modifier we already released
	const post = (e) => { $.CGEventSetFlags(e, flags()); $.CGEventPost($.kCGHIDEventTap, e); };
	const mouseEvent = (type, button, dx, dy, clicks) => {
		const e = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(cur.x, cur.y), B[button]);
		$.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaX, dx);
		$.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaY, dy);
		if (clicks) $.CGEventSetIntegerValueField(e, $.kCGMouseEventClickState, clicks);
		post(e);
	};
	const moveTo = (x, y, dx, dy) => {
		cur = {x, y};
		const b = ['left', 'right', 'middle'].find((k) => held[k]);
		mouseEvent(b ? DRAG[b] : 5, b || 'left', dx, dy, 0);
	};
	const key = (code, down) => {
		const i = keys.indexOf(code);
		if (down && i < 0) keys.push(code);
		if (!down && i >= 0) keys.splice(i, 1);
		post($.CGEventCreateKeyboardEvent(null, code, down));
	};
	const button = (b, down, clicks) => { held[b] = down; ours[b] = down; mouseEvent(down ? DOWN[b] : UP[b], b, 0, 0, clicks); };
	const segs = {};
	// Warm up: the first call into each bridged function costs ~10-20 ms, which would land on the
	// first events. Build one of each event without posting it, and post one zero-length move.
	const warm = $.CGEventCreateMouseEvent(null, 1, $.CGPointMake(cur.x, cur.y), 0);
	$.CGEventSetIntegerValueField(warm, $.kCGMouseEventDeltaX, 0);
	$.CGEventSetFlags(warm, 0);
	$.CGEventKeyboardSetUnicodeString($.CGEventCreateKeyboardEvent(null, 0, true), 1, [97]);
	$.CGEventSetLocation($.CGEventCreateScrollWheelEvent2 ? $.CGEventCreateScrollWheelEvent2(null, 0, 2, 0, 0, 0) : $.CGEventCreateScrollWheelEvent(null, 0, 2, 0, 0), $.CGPointMake(cur.x, cur.y));
	$.CGEventSourceButtonState(0, 0);
	moveTo(cur.x, cur.y, 0, 0);
	now();
	$.NSThread.sleepForTimeInterval(0.03);
	const waitUntil = (target) => {
		for (let r = target - now(); r > 0; r = target - now()) {
			if (r > p.spin) $.NSThread.sleepForTimeInterval((r - p.spin) / 1000);
		}
	};
	const t0 = now();
	let sent = 0;
	let maxDrift = 0;
	let totalDrift = 0;
	const released = [];
	try {
		for (const ev of p.events) {
			waitUntil(t0 + ev[0]);
			const kind = ev[1];
			if (kind === 'k') key(ev[2], ev[3]);
			else if (kind === 'c') {
				const e = $.CGEventCreateKeyboardEvent(null, 0, ev[3]);
				$.CGEventKeyboardSetUnicodeString(e, ev[2].length, ev[2]);
				post(e);
			} else if (kind === 'b') button(ev[2], ev[3], ev[4]);
			else if (kind === 'm') {
				if (ev[5] === 0) { segs[ev[2]] = cur; continue; }
				const s = segs[ev[2]] || cur;
				const x = Math.round(s.x + ((ev[3] - s.x) * ev[5]));
				const y = Math.round(s.y + ((ev[4] - s.y) * ev[5]));
				moveTo(x, y, x - cur.x, y - cur.y);
			} else if (kind === 'r') moveTo(cur.x, cur.y, ev[2], ev[3]); // motion in the delta fields only (see pointer.ts moveRelative)
			else if (kind === 's') {
				// Pixel units; the wheel axes count up/left as positive
				const e = $.CGEventCreateScrollWheelEvent2 ? $.CGEventCreateScrollWheelEvent2(null, 0, 2, -ev[3], -ev[2], 0) : $.CGEventCreateScrollWheelEvent(null, 0, 2, -ev[3], -ev[2]);
				$.CGEventSetLocation(e, $.CGPointMake(cur.x, cur.y));
				post(e);
			}
			// Drift is measured once the event is posted, so it includes the cost of posting it
			const drift = Math.max(0, now() - t0 - ev[0]);
			sent++;
			if (drift > maxDrift) maxDrift = drift;
			totalDrift += drift;
		}
		waitUntil(t0 + p.end);
	} finally {
		for (const code of keys.slice().reverse()) { released.push(code); key(code, false); }
		for (const b of Object.keys(B)) if (ours[b] && held[b]) { released.push(b); button(b, false, 0); }
	}
	return JSON.stringify({actual: now() - t0, sent, maxDrift, avgDrift: sent ? totalDrift / sent : 0, released});
}
`;

/** Last resort if the player died (crash, timeout): release whatever it may have left held. */
const macReleaseScript = `
ObjC.import('CoreGraphics');
function run(argv) {
	const p = JSON.parse(argv[0]);
	for (const code of p.keys) {
		if ($.CGEventSourceKeyState(0, code)) $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateKeyboardEvent(null, code, false));
	}
	const B = {left: 0, right: 1, middle: 2};
	const UP = {left: 2, right: 4, middle: 26};
	const at = $.CGEventGetLocation($.CGEventCreate(null));
	for (const b of p.buttons) {
		if ($.CGEventSourceButtonState(0, B[b])) $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, UP[b], at, B[b]));
	}
	return 'ok';
}
`;

/** Before each event, sleep until this many ms before it and busy-wait the rest (see above). */
const spinMs = 70;

type MacEvent = [number, string, ...unknown[]];

/** Encode for the JXA player. Throws, before anything is sent, on keys macOS has no keycode for. */
export function encodeForMac(compiled: CompiledSequence): {events: MacEvent[]; keyCodes: number[]; buttons: string[]} {
	const keyCodes = new Set<number>();
	const buttons = new Set<string>();
	const events = compiled.events.map(({t, op}): MacEvent => {
		switch (op.kind) {
			case 'key': {
				const code = macKeyCode(op.key);
				if (code === undefined) {
					throw new Error(`run_sequence can't send ${Key[op.key]} on macOS`);
				}

				keyCodes.add(code);
				return [t, 'k', code, op.down];
			}

			case 'char':
				return [t, 'c', Array.from({length: op.char.length}, (_, i) => op.char.charCodeAt(i)), op.down];
			case 'button':
				buttons.add(op.button);
				return [t, 'b', op.button, op.down, op.clicks];
			case 'move':
				return [t, 'm', op.seg, op.x, op.y, op.e];
			case 'rel':
				return [t, 'r', op.dx, op.dy];
			case 'scroll':
				return [t, 's', op.dx, op.dy];
		}

		throw new Error('unreachable');
	});
	return {events, keyCodes: [...keyCodes], buttons: [...buttons]};
}

export type JxaRunner = (script: string, arg: string, timeoutMs: number) => Promise<string>;

/** Run a JXA script piped over stdin, with one JSON argument. Rejects on failure or timeout. */
export const runJxa: JxaRunner = async (script, arg, timeoutMs) => new Promise((resolve, reject) => {
	const child = spawn('osascript', ['-l', 'JavaScript', '-', arg], {stdio: ['pipe', 'pipe', 'pipe']});
	let stdout = '';
	let stderr = '';
	const timer = setTimeout(() => {
		child.kill('SIGKILL');
		reject(new Error(`run_sequence player timed out after ${timeoutMs} ms`));
	}, timeoutMs);
	child.stdout.on('data', (d: Buffer) => {
		stdout += d.toString();
	});
	child.stderr.on('data', (d: Buffer) => {
		stderr += d.toString();
	});
	child.on('error', (error) => {
		clearTimeout(timer);
		reject(error);
	});
	child.on('close', (code) => {
		clearTimeout(timer);
		if (code === 0) {
			resolve(stdout.trim());
		} else {
			reject(new Error(`run_sequence player failed (exit ${code}): ${stderr.trim()}`));
		}
	});
	child.stdin.end(script);
});

const keyName = (code: number) => {
	const key = Object.values(Key).find((k) => typeof k === 'number' && macKeyCode(k) === code);
	return typeof key === 'number' ? Key[key] : `keycode ${code}`;
};

/**
 * Play a compiled sequence on macOS. The player releases what it holds when it finishes or
 * throws; if the player process itself dies, a second script releases any key or button the
 * sequence used that macOS still reports as down.
 */
export async function playOnMac(compiled: CompiledSequence, run: JxaRunner = runJxa): Promise<SequenceResult> {
	const {events, keyCodes, buttons} = encodeForMac(compiled);
	const payload = JSON.stringify({events, end: compiled.durationMs, spin: spinMs});
	let output: string;
	try {
		output = await run(macSequenceScript, payload, compiled.durationMs + 15_000);
	} catch (error) {
		await run(macReleaseScript, JSON.stringify({keys: keyCodes, buttons}), 10_000).catch(() => undefined);
		throw error;
	}

	const r = JSON.parse(output) as {actual: number; sent: number; maxDrift: number; avgDrift: number; released: (number | string)[]};
	const round1 = (n: number) => Math.round(n * 10) / 10;
	return {
		ok: true,
		planned_ms: compiled.durationMs,
		actual_ms: round1(r.actual),
		events_sent: r.sent,
		max_drift_ms: round1(r.maxDrift),
		avg_drift_ms: round1(r.avgDrift),
		released_at_end: r.released.map((x) => (typeof x === 'number' ? keyName(x) : `${x} button`)),
	};
}
