import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Key} from '@nut-tree-fork/nut-js';
import {toKeys} from './xdotoolStringToKeys.js';
import type {CompiledSequence} from './sequence.js';

/*
 * The on-screen overlay (macOS and Windows): an agent cursor that glides to each target before the action
 * fires, a ripple at each click, a HUD of keys and typed text, a banner with the run's goal, and a
 * plain-language caption for each step (narration.ts) with the run's progress and outcome.
 * It is for people watching the agent live or in a recording; the agent never sees it (perception
 * captures leave it out).
 *
 * dist/bin/overlay-helper (helper/overlay-helper.swift; overlay-helper.exe from
 * helper/overlay-helper-win.cs on Windows) draws it. It is started on first use and
 * sent one JSON line per event, fire and forget: nothing waits for it, and if it is missing or dies
 * the actions run exactly as without it.
 */

export type XY = {x: number; y: number};

export type OverlaySettings = {
	/** Draw the overlay and glide the agent cursor before mouse actions. */
	show: boolean;
	/** Move the real pointer smoothly to targets instead of warping it. */
	realGlide: boolean;
	/** How long a glide takes. */
	glideMs: number;
};

export const defaultGlideMs = 200;
export const maxGlideMs = 1000;

const truthy = (v: string | undefined) => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';

/** The per-call flags, falling back to the environment (COMPUTER_USE_MCP_OVERLAY, _GLIDE, _GLIDE_MS). */
export function overlaySettings(
	args: {show?: boolean | undefined; real_mouse_glide?: boolean | undefined},
	env: Record<string, string | undefined> = process.env,
): OverlaySettings {
	const ms = Number(env.COMPUTER_USE_MCP_GLIDE_MS);
	return {
		show: args.show ?? truthy(env.COMPUTER_USE_MCP_OVERLAY),
		realGlide: args.real_mouse_glide ?? truthy(env.COMPUTER_USE_MCP_GLIDE),
		glideMs: Number.isFinite(ms) && env.COMPUTER_USE_MCP_GLIDE_MS !== '' && env.COMPUTER_USE_MCP_GLIDE_MS !== undefined
			? Math.max(0, Math.min(maxGlideMs, ms))
			: defaultGlideMs,
	};
}

/** How long to glide from `from` to `to`: nothing if already there (or unknown start counts as far). */
export function glideDuration(from: XY | undefined, to: XY, glideMs: number): number {
	if (from && Math.hypot(to.x - from.x, to.y - from.y) < 3) {
		return 0;
	}

	return glideMs;
}

const modifierGlyphs: Partial<Record<Key, string>> = {
	[Key.LeftControl]: '⌃',
	[Key.RightControl]: '⌃',
	[Key.LeftAlt]: '⌥',
	[Key.RightAlt]: '⌥',
	[Key.LeftShift]: '⇧',
	[Key.RightShift]: '⇧',
	[Key.LeftSuper]: '⌘',
	[Key.RightSuper]: '⌘',
	[Key.LeftCmd]: '⌘',
	[Key.RightCmd]: '⌘',
	[Key.LeftWin]: '⌘',
	[Key.RightWin]: '⌘',
	[Key.Fn]: 'fn',
};

/** Mac order for modifier glyphs in a combo. */
const modifierOrder = ['fn', '⌃', '⌥', '⇧', '⌘'];

const keyGlyphs: Partial<Record<Key, string>> = {
	[Key.Return]: '↩',
	[Key.Enter]: '⌤',
	[Key.Tab]: '⇥',
	[Key.Escape]: '⎋',
	[Key.Backspace]: '⌫',
	[Key.Delete]: '⌦',
	[Key.Space]: '␣',
	[Key.Up]: '↑',
	[Key.Down]: '↓',
	[Key.Left]: '←',
	[Key.Right]: '→',
	[Key.PageUp]: '⇞',
	[Key.PageDown]: '⇟',
	[Key.Home]: '↖',
	[Key.End]: '↘',
	[Key.CapsLock]: '⇪',
	[Key.Minus]: '-',
	[Key.Equal]: '=',
	[Key.LeftBracket]: '[',
	[Key.RightBracket]: ']',
	[Key.Backslash]: '\\',
	[Key.Semicolon]: ';',
	[Key.Quote]: '\'',
	[Key.Grave]: '`',
	[Key.Comma]: ',',
	[Key.Period]: '.',
	[Key.Slash]: '/',
};

/** One key as shown in the HUD: a glyph for modifiers and special keys, else its name ("L", "F5"). */
export function keyGlyph(key: Key): string {
	const glyph = modifierGlyphs[key] ?? keyGlyphs[key];
	if (glyph) {
		return glyph;
	}

	const name = Key[key] ?? String(key);
	return name.replace(/^Num(?=\d$)/, '').replace(/^NumPad(?=\d$)/, 'Num ');
}

/** How keys are shown: Mac glyphs ("⇧⌘T") or Windows names ("Ctrl+Shift+T"). */
export type KeyStyle = 'mac' | 'windows';

let keyStyle: KeyStyle = process.platform === 'win32' ? 'windows' : 'mac';

/** The key style for labels and narration; defaults to the platform's. */
export function getKeyStyle(): KeyStyle {
	return keyStyle;
}

export function setKeyStyle(style: KeyStyle): void {
	keyStyle = style;
}

const windowsModifiers: Partial<Record<Key, string>> = {
	[Key.LeftControl]: 'Ctrl',
	[Key.RightControl]: 'Ctrl',
	[Key.LeftAlt]: 'Alt',
	[Key.RightAlt]: 'Alt',
	[Key.LeftShift]: 'Shift',
	[Key.RightShift]: 'Shift',
	[Key.LeftSuper]: 'Win',
	[Key.RightSuper]: 'Win',
	[Key.LeftCmd]: 'Win',
	[Key.RightCmd]: 'Win',
	[Key.LeftWin]: 'Win',
	[Key.RightWin]: 'Win',
	[Key.LeftMeta]: 'Win',
	[Key.RightMeta]: 'Win',
	[Key.Fn]: 'Fn',
};

const windowsModifierOrder = ['Fn', 'Ctrl', 'Alt', 'Shift', 'Win'];

const windowsKeyNames: Partial<Record<Key, string>> = {
	[Key.Return]: 'Enter',
	[Key.Enter]: 'Enter',
	[Key.Escape]: 'Esc',
	[Key.Delete]: 'Del',
	[Key.Backspace]: 'Backspace',
	[Key.Space]: 'Space',
	[Key.Tab]: 'Tab',
	[Key.PageUp]: 'PgUp',
	[Key.PageDown]: 'PgDn',
	[Key.Home]: 'Home',
	[Key.End]: 'End',
	[Key.CapsLock]: 'CapsLock',
};

/** Keys held together as one label: "⇧⌘T" (mac) or "Ctrl+Shift+T" (windows). */
export function comboLabel(keys: Key[], style: KeyStyle = keyStyle): string {
	if (style === 'windows') {
		const names = keys.map((k) => windowsModifiers[k] ?? windowsKeyNames[k] ?? keyGlyph(k));
		const mods = [...new Set(names.filter((n) => windowsModifierOrder.includes(n)))].sort((a, b) => windowsModifierOrder.indexOf(a) - windowsModifierOrder.indexOf(b));
		return [...mods, ...names.filter((n) => !windowsModifierOrder.includes(n))].join('+');
	}

	const glyphs = keys.map(keyGlyph);
	const mods = [...new Set(glyphs.filter((g) => modifierOrder.includes(g)))].sort((a, b) => modifierOrder.indexOf(a) - modifierOrder.indexOf(b));
	const rest = glyphs.filter((g) => !modifierOrder.includes(g));
	return mods.join('') + rest.join('+');
}

/** A key or combo as shown in the HUD: "cmd+shift+t" -> "⇧⌘T" on a Mac, "ctrl+shift+t" -> "Ctrl+Shift+T" on Windows. */
export function keyLabel(text: string, style: KeyStyle = keyStyle): string {
	let keys: Key[];
	try {
		keys = toKeys(text);
	} catch {
		return text;
	}

	return comboLabel(keys, style);
}

/** Typed text as shown in the HUD: line breaks as ↩, tabs as ⇥, other control characters dropped. */
export function typedLabel(text: string): string {
	return text.replace(/\r?\n/g, '↩').replace(/\t/g, '⇥').replace(/\p{Cc}/gu, '');
}

/** Rough time nut-js takes to type `text`, for revealing it in the HUD as it goes. */
export function typingMs(text: string): number {
	return Math.min(5000, text.length * 12);
}

export type OverlayEvent =
	| {cmd: 'move'; x: number; y: number; ms: number}
	| {cmd: 'path'; points: [number, number][]; ms: number}
	| {cmd: 'click'; x: number; y: number; button?: string; count?: number}
	| {cmd: 'box'; x: number; y: number; w: number; h: number}
	| {cmd: 'key'; text: string}
	| {cmd: 'type'; text: string; ms: number}
	/** The narration: a sentence, with "Step 4 of 5" and a progress bar when step/total are given; tone colours the outcome. */
	| {cmd: 'caption'; text: string; ttl?: number; step?: number; total?: number; tone?: 'done' | 'failed'}
	/** The goal banner at the top, for the whole run; "" hides it. */
	| {cmd: 'goal'; text: string; ttl?: number}
	| {cmd: 'hide'};

/**
 * Overlay events for a compiled run_sequence, timed from its start: where its absolute moves go,
 * its clicks, keys and typed characters. `start` is the real cursor position when it begins;
 * relative moves are followed from there (they may not move a locked game cursor, but show intent).
 */
export function sequenceOverlay(compiled: CompiledSequence, start: XY): {t: number; ev: OverlayEvent}[] {
	const out: {t: number; ev: OverlayEvent}[] = [];
	const segStart = new Map<number, {t: number; at: XY}>();
	let cursor = start;
	let lastRelT = -Infinity;
	let typed = '';
	let typedT = 0;
	const flushTyped = () => {
		if (typed) {
			out.push({t: typedT, ev: {cmd: 'type', text: typed, ms: 0}});
			typed = '';
		}
	};

	const held: Key[] = [];
	for (const {t, op} of compiled.events) {
		switch (op.kind) {
			case 'move':
				if (op.e === 0) {
					segStart.set(op.seg, {t, at: cursor});
				} else {
					const s = segStart.get(op.seg);
					const from = s?.at ?? cursor;
					cursor = {x: Math.round(from.x + ((op.x - from.x) * op.e)), y: Math.round(from.y + ((op.y - from.y) * op.e))};
					if (op.e === 1) {
						out.push({
							t: s?.t ?? t, ev: {
								cmd: 'move', x: op.x, y: op.y, ms: Math.max(0, t - (s?.t ?? t)),
							},
						});
					}
				}

				break;
			case 'rel':
				cursor = {x: cursor.x + op.dx, y: cursor.y + op.dy};
				// Thin out relative moves to one overlay update every ~50 ms
				if (t - lastRelT >= 50) {
					out.push({t, ev: {cmd: 'move', ...cursor, ms: 50}});
					lastRelT = t;
				}

				break;
			case 'button':
				if (op.down) {
					out.push({
						t, ev: {
							cmd: 'click', ...cursor, button: op.button, count: 1,
						},
					});
				}

				break;
			case 'key':
				if (op.down) {
					flushTyped();
					held.push(op.key);
					out.push({t, ev: {cmd: 'key', text: comboLabel(held)}});
				} else if (held.includes(op.key)) {
					held.splice(held.indexOf(op.key), 1);
				}

				break;
			case 'char':
				if (op.down) {
					if (!typed) {
						typedT = t;
					}

					typed += typedLabel(op.char);
				}

				break;
			case 'scroll':
				break;
		}
	}

	flushTyped();
	return out.sort((a, b) => a.t - b.t);
}

const helperPath = fileURLToPath(new URL(process.platform === 'win32' ? '../bin/overlay-helper.exe' : '../bin/overlay-helper', import.meta.url));

/** Restart a dead helper at most this often. */
const restartAfterMs = 5000;

/** Client for the overlay helper. Every method is fire and forget and never throws. */
export class Overlay {
	private proc: ChildProcessWithoutNullStreams | undefined;
	private failedAt = -Infinity;
	/** Resolves once the helper's window is on screen (or it gave up). */
	private readyPromise: Promise<void> = Promise.resolve();
	/** Where the agent cursor was last sent, to skip a glide to where it already is. */
	private at: XY | undefined;

	constructor(private readonly path = helperPath) {}

	/** Whether the overlay can be shown here (macOS or Windows, with the helper built). */
	get supported(): boolean {
		return (process.platform === 'darwin' || process.platform === 'win32') && existsSync(this.path);
	}

	/** The helper's pid while it's running, for perception captures to leave its window out. */
	get pid(): number | undefined {
		return this.proc?.pid;
	}

	/** Start the helper if it isn't running. Returns whether it is. */
	ensure(): boolean {
		if (this.proc) {
			return true;
		}

		if (!this.supported || performance.now() - this.failedAt < restartAfterMs) {
			return false;
		}

		try {
			const child = spawn(this.path, [], {stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true}) as unknown as ChildProcessWithoutNullStreams;
			let markReady = () => undefined as void;
			this.readyPromise = new Promise<void>((resolve) => {
				markReady = resolve;
			});
			child.stdout.setEncoding('utf8');
			child.stdout.on('data', (chunk: string) => {
				if (chunk.includes('ready')) {
					markReady();
				}
			});
			const gone = () => {
				markReady();
				if (this.proc === child) {
					this.proc = undefined;
					this.at = undefined;
					this.failedAt = performance.now();
				}
			};

			child.on('exit', gone);
			child.on('error', gone);
			// A write after it died must not crash the server
			child.stdin.on('error', gone);
			child.unref();
			(child.stdin as unknown as {unref?: () => void}).unref?.();
			(child.stdout as unknown as {unref?: () => void}).unref?.();
			this.proc = child;
			return true;
		} catch {
			this.failedAt = performance.now();
			return false;
		}
	}

	/**
	 * Wait (at most `maxMs`) until the helper's window is on screen. Only the call that starts the
	 * helper waits, about 0.2-0.4 s; after that this returns at once.
	 */
	async ready(maxMs = 1000): Promise<void> {
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([this.readyPromise, new Promise<void>((resolve) => {
			timer = setTimeout(resolve, maxMs);
		})]);
		clearTimeout(timer);
	}

	send(ev: OverlayEvent): void {
		if (!this.ensure()) {
			return;
		}

		try {
			this.proc!.stdin.write(`${JSON.stringify(ev)}\n`);
		} catch {
			/* the exit handler resets it */
		}

		if (ev.cmd === 'move' || ev.cmd === 'click') {
			this.at = {x: ev.x, y: ev.y};
		} else if (ev.cmd === 'path') {
			const last = ev.points.at(-1);
			this.at = last ? {x: last[0], y: last[1]} : this.at;
		}
	}

	/** Glide the agent cursor to `to`. Returns how long the glide takes (0 if it is already there or the overlay is down). */
	glide(to: XY, glideMs: number): number {
		if (!this.ensure()) {
			return 0;
		}

		const ms = glideDuration(this.at, to, glideMs);
		this.send({
			cmd: 'move', x: Math.round(to.x), y: Math.round(to.y), ms,
		});
		return ms;
	}
}

export const overlay = new Overlay();
