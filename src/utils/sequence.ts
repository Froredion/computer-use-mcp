import {
	Key, keyboard, mouse, Point, Button,
} from '@nut-tree-fork/nut-js';
import {z} from 'zod';
import {toKeys} from './xdotoolStringToKeys.js';
import {toLogicalPoint, type ScreenSpace} from './scaling.js';
import {easeInOut, relativeSteps, type DragButton} from './pointer.js';

/*
 * run_sequence: a timed choreography of inputs, played back locally with no model in the loop.
 *
 * A sequence is a set of tracks that all start at t=0; the steps in a track run back to back.
 * It's compiled up front into one time-sorted list of low-level events (key down/up, button
 * down/up, moves, scrolls), so the whole thing is validated before anything is sent, and then
 * played by a single scheduler: on macOS a JXA script posting CGEvents (see sequenceMac.ts),
 * elsewhere `playSequence` over nut-js.
 */

/** Longest a sequence may run, end to end. */
export const maxSequenceMs = 60_000;
export const maxSteps = 1000;
export const maxTracks = 16;
export const maxEvents = 20_000;

/** One frame at 60fps: the spacing of stepped moves and scrolls. */
const frameMs = 16;
/** How long `key` holds its keys, so games polling once per frame see them. */
const keyTapMs = 30;
/** How long `click` holds the button, and the gap between clicks of a double/triple click. */
const clickHoldMs = 40;
const clickGapMs = 60;
/** Typing speed: a character every charMs, each held for charHoldMs. */
const charMs = 25;
const charHoldMs = 10;
/** Before and after a drag's movement the button is held still, up to this long. */
const dragHoldMs = 80;
const defaultDragMs = 500;
const defaultScrollPixels = 300;

const pointSchema = z.array(z.number()).length(2);

export const stepActions = [
	'key',
	'key_down',
	'key_up',
	'hold_key',
	'type',
	'click',
	'mouse_down',
	'mouse_up',
	'mouse_move',
	'mouse_move_relative',
	'drag',
	'scroll',
	'wait',
] as const;

export const stepSchema = z.object({
	action: z.enum(stepActions),
	text: z.string().optional().describe('Key or combo (key, key_down, key_up, hold_key), text (type), or scroll direction like "down" or "up:600"'),
	coordinate: pointSchema.optional().describe('(x, y) in screenshot pixels: where to click/press/release/scroll, the mouse_move target, or the drag end'),
	start_coordinate: pointSchema.optional().describe('(x, y): where a drag starts (default: wherever the cursor is)'),
	offset: pointSchema.optional().describe('(dx, dy) in screenshot pixels, for mouse_move_relative'),
	button: z.enum(['left', 'right', 'middle']).optional().describe('Mouse button (default left)'),
	count: z.number().int().min(1).max(3).optional().describe('Clicks, for click (2 = double click)'),
	duration: z.number().nonnegative().max(60).optional().describe('Seconds. Required for hold_key and wait; for mouse_move, mouse_move_relative, drag and scroll it is how long the motion takes'),
}).strict();

export const sequenceSchema = z.object({
	tracks: z.array(z.array(stepSchema).min(1)).min(1).max(maxTracks).describe('Tracks run in parallel from t=0; the steps within a track run one after another'),
}).strict();

export type Step = z.infer<typeof stepSchema>;
export type Sequence = z.infer<typeof sequenceSchema>;

export type SeqOp =
	| {kind: 'key'; key: Key; down: boolean}
	| {kind: 'char'; char: string; down: boolean}
	| {kind: 'button'; button: DragButton; down: boolean; clicks: number}
	/**
	 * Absolute move, part of segment `seg`: the cursor goes to start + (to - start) * e, where start
	 * is wherever the cursor was when the segment's first op (always e = 0, which moves nothing) ran.
	 * Deciding the start at play time keeps parallel tracks that both move the mouse consistent.
	 */
	| {kind: 'move'; seg: number; x: number; y: number; e: number}
	| {kind: 'rel'; dx: number; dy: number}
	/** Scroll by pixels; positive dy scrolls down, positive dx right. */
	| {kind: 'scroll'; dx: number; dy: number};

export type SeqEvent = {t: number; track: number; op: SeqOp};

export type CompiledSequence = {
	/** Sorted by time; events at the same time keep track order, then step order. */
	events: SeqEvent[];
	/** When the longest track ends, in ms. Held keys and buttons are released then. */
	durationMs: number;
};

export type SequenceResult = {
	ok: true;
	planned_ms: number;
	actual_ms: number;
	events_sent: number;
	max_drift_ms: number;
	avg_drift_ms: number;
	/** Keys and buttons still held when the sequence ended, which were released for you. */
	released_at_end: string[];
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Validate a sequence and turn it into a time-sorted event list, in logical screen coordinates.
 * Throws with the step's path (e.g. "tracks[1][0] (drag): ...") on the first problem; nothing is
 * sent unless the whole sequence compiles.
 */
export function compileSequence(sequence: Sequence, space: ScreenSpace): CompiledSequence {
	const {tracks} = sequence;
	if (tracks.length === 0 || tracks.length > maxTracks) {
		throw new Error(`run_sequence needs 1 to ${maxTracks} tracks`);
	}

	const stepCount = tracks.reduce((n, track) => n + track.length, 0);
	if (stepCount > maxSteps) {
		throw new Error(`run_sequence allows at most ${maxSteps} steps in total, got ${stepCount}`);
	}

	const events: SeqEvent[] = [];
	let nextSeg = 0;
	let durationMs = 0;

	tracks.forEach((track, trackIndex) => {
		let t = 0;
		track.forEach((step, stepIndex) => {
			const where = `tracks[${trackIndex}][${stepIndex}] (${step.action})`;
			const fail = (message: string): never => {
				throw new Error(`${where}: ${message}`);
			};

			const at = (offsetMs: number, op: SeqOp) => {
				events.push({t: round1(t + offsetMs), track: trackIndex, op});
			};

			const point = (c: number[] | undefined, name: string) => (c ? toLogicalPoint(c as [number, number], `${where} ${name}`, space) : undefined);
			const keysOf = (text: string | undefined) => {
				if (!text) {
					fail('text (a key or combo like "shift+w") is required');
				}

				try {
					return toKeys(text!);
				} catch (error) {
					return fail((error as Error).message);
				}
			};

			const ms = step.duration === undefined ? undefined : step.duration * 1000;
			const button = step.button ?? 'left';
			// A move segment towards `to`: starts at offsetMs, and reaches it over moveMs in eased frames
			const glide = (to: [number, number], offsetMs: number, moveMs: number) => {
				const seg = nextSeg;
				nextSeg += 1;
				const [x, y] = to;
				at(offsetMs, {
					kind: 'move', seg, x, y, e: 0,
				});
				const n = Math.max(1, Math.round(moveMs / frameMs));
				for (let i = 1; i <= n; i++) {
					at(offsetMs + ((moveMs * i) / n), {
						kind: 'move', seg, x, y, e: easeInOut(i / n),
					});
				}
			};

			const moveTo = (to: [number, number], offsetMs: number) => {
				glide(to, offsetMs, 0);
			};

			let stepMs = 0;
			switch (step.action) {
				case 'key':
				case 'hold_key': {
					const keys = keysOf(step.text);
					if (step.action === 'hold_key' && !ms) {
						fail('duration (seconds) is required');
					}

					stepMs = step.action === 'key' ? keyTapMs : ms!;
					for (const key of keys) {
						at(0, {kind: 'key', key, down: true});
					}

					for (const key of [...keys].reverse()) {
						at(stepMs, {kind: 'key', key, down: false});
					}

					break;
				}

				case 'key_down':
				case 'key_up': {
					const keys = keysOf(step.text);
					const down = step.action === 'key_down';
					for (const key of down ? keys : [...keys].reverse()) {
						at(0, {kind: 'key', key, down});
					}

					break;
				}

				case 'type': {
					if (!step.text) {
						fail('text is required');
					}

					const chars = Array.from(step.text!);
					if (chars.length > 500) {
						fail('at most 500 characters per type step');
					}

					chars.forEach((char, i) => {
						const special = char === '\n' ? Key.Return : (char === '\t' ? Key.Tab : undefined);
						for (const down of [true, false]) {
							const offset = (i * charMs) + (down ? 0 : charHoldMs);
							at(offset, special === undefined ? {kind: 'char', char, down} : {kind: 'key', key: special, down});
						}
					});
					stepMs = chars.length * charMs;
					break;
				}

				case 'click': {
					const target = point(step.coordinate, 'coordinate');
					if (target) {
						moveTo(target, 0);
					}

					const count = step.count ?? 1;
					for (let i = 0; i < count; i++) {
						const start = i * (clickHoldMs + clickGapMs);
						at(start, {
							kind: 'button', button, down: true, clicks: i + 1,
						});
						at(start + clickHoldMs, {
							kind: 'button', button, down: false, clicks: i + 1,
						});
					}

					stepMs = (count * clickHoldMs) + ((count - 1) * clickGapMs);
					break;
				}

				case 'mouse_down':
				case 'mouse_up': {
					const target = point(step.coordinate, 'coordinate');
					if (target) {
						moveTo(target, 0);
					}

					at(0, {
						kind: 'button', button, down: step.action === 'mouse_down', clicks: 1,
					});
					break;
				}

				case 'mouse_move': {
					const target = point(step.coordinate, 'coordinate') ?? fail('coordinate is required');
					stepMs = ms ?? 0;
					glide(target, 0, stepMs);

					break;
				}

				case 'mouse_move_relative': {
					const offset = step.offset ?? fail('offset (dx, dy) is required');
					const [dx, dy] = [Math.round(offset[0]! * space.scale), Math.round(offset[1]! * space.scale)];
					const deltas = ms === undefined ? relativeSteps(dx, dy) : relativeSteps(dx, dy, Math.max(1, Math.round(ms / frameMs)));
					stepMs = ms ?? deltas.length * frameMs;
					deltas.forEach((d, i) => {
						at((stepMs * (i + 1)) / deltas.length, {kind: 'rel', dx: d.x, dy: d.y});
					});
					break;
				}

				case 'drag': {
					const target = point(step.coordinate, 'coordinate') ?? fail('coordinate (where the drag ends) is required');
					const start = point(step.start_coordinate, 'start_coordinate');
					stepMs = ms ?? defaultDragMs;
					if (stepMs <= 0) {
						fail('duration must be more than 0');
					}

					// Hold still briefly after pressing and before releasing, so the press and the motion land in different frames
					const hold = Math.min(dragHoldMs, stepMs * 0.15);
					const moveMs = stepMs - (2 * hold);
					if (start) {
						moveTo(start, 0);
					}

					at(0, {
						kind: 'button', button, down: true, clicks: 1,
					});
					glide(target, hold, moveMs);

					at(stepMs, {
						kind: 'button', button, down: false, clicks: 1,
					});
					break;
				}

				case 'scroll': {
					const [direction = '', amountText] = (step.text ?? '').toLowerCase().split(':');
					const amount = amountText === undefined ? defaultScrollPixels : Number(amountText);
					if (!Number.isFinite(amount) || amount <= 0) {
						fail(`invalid scroll amount "${amountText}"`);
					}

					const units: Record<string, [number, number]> = {
						up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0],
					};
					const unit = units[direction] ?? fail('text must be a direction: "up", "down", "left" or "right", optionally with ":pixels" (e.g. "down:600")');

					const target = point(step.coordinate, 'coordinate');
					if (target) {
						moveTo(target, 0);
					}

					stepMs = ms ?? 0;
					const chunks = relativeSteps(unit[0] * Math.round(amount), unit[1] * Math.round(amount), Math.max(1, Math.round(stepMs / frameMs)));
					chunks.forEach((d, i) => {
						at(chunks.length === 1 ? 0 : (stepMs * (i + 1)) / chunks.length, {kind: 'scroll', dx: d.x, dy: d.y});
					});
					break;
				}

				case 'wait': {
					if (!ms) {
						fail('duration (seconds) is required');
					}

					stepMs = ms!;
					break;
				}
			}

			t += stepMs;
		});

		if (t > maxSequenceMs) {
			throw new Error(`tracks[${trackIndex}] runs ${round1(t / 1000)}s; a sequence may run at most ${maxSequenceMs / 1000}s`);
		}

		durationMs = Math.max(durationMs, t);
	});

	if (events.length > maxEvents) {
		throw new Error(`run_sequence would send ${events.length} events, more than the ${maxEvents} allowed; use shorter or fewer motions`);
	}

	// Stable sort: same-time events stay in track order, then in the order their steps produced them
	events.sort((a, b) => a.t - b.t);
	return {events, durationMs: round1(durationMs)};
}

/** What playSequence drives. Positions are logical screen coordinates. */
export type InputBackend = {
	position(): Promise<{x: number; y: number}>;
	moveTo(x: number, y: number): Promise<void>;
	key(key: Key, down: boolean): Promise<void>;
	char(char: string, down: boolean): Promise<void>;
	button(button: DragButton, down: boolean, clicks: number): Promise<void>;
	scroll(dx: number, dy: number): Promise<void>;
};

export type Clock = {now(): number; sleep(ms: number): Promise<void>};

const realClock: Clock = {
	now: () => performance.now(),
	sleep: async (ms) => new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	}),
};

/**
 * Play a compiled sequence through `backend` on a JS timer. Every key and button the sequence
 * pressed and didn't release is released at the end, also when something throws partway.
 */
export async function playSequence(compiled: CompiledSequence, backend: InputBackend, clock: Clock = realClock): Promise<SequenceResult> {
	const heldKeys: Key[] = [];
	const heldButtons = new Set<DragButton>();
	const segments = new Map<number, {x: number; y: number}>();
	const released: string[] = [];
	let cursor = await backend.position();
	let sent = 0;
	let maxDrift = 0;
	let totalDrift = 0;

	const waitUntil = async (target: number) => {
		const remaining = target - clock.now();
		if (remaining > 0) {
			await clock.sleep(remaining);
		}
	};

	const start = clock.now();
	try {
		for (const {t, op} of compiled.events) {
			// eslint-disable-next-line no-await-in-loop
			await waitUntil(start + t);
			const drift = Math.max(0, clock.now() - start - t);
			switch (op.kind) {
				case 'key':
					if (op.down && !heldKeys.includes(op.key)) {
						heldKeys.push(op.key);
					} else if (!op.down && heldKeys.includes(op.key)) {
						heldKeys.splice(heldKeys.indexOf(op.key), 1);
					}

					// eslint-disable-next-line no-await-in-loop
					await backend.key(op.key, op.down);
					break;
				case 'char':
					// eslint-disable-next-line no-await-in-loop
					await backend.char(op.char, op.down);
					break;
				case 'button':
					if (op.down) {
						heldButtons.add(op.button);
					} else {
						heldButtons.delete(op.button);
					}

					// eslint-disable-next-line no-await-in-loop
					await backend.button(op.button, op.down, op.clicks);
					break;
				case 'move': {
					if (op.e === 0) {
						segments.set(op.seg, cursor);
						continue;
					}

					const from = segments.get(op.seg) ?? cursor;
					cursor = {x: Math.round(from.x + ((op.x - from.x) * op.e)), y: Math.round(from.y + ((op.y - from.y) * op.e))};
					// eslint-disable-next-line no-await-in-loop
					await backend.moveTo(cursor.x, cursor.y);
					break;
				}

				case 'rel':
					cursor = {x: cursor.x + op.dx, y: cursor.y + op.dy};
					// eslint-disable-next-line no-await-in-loop
					await backend.moveTo(cursor.x, cursor.y);
					break;
				case 'scroll':
					// eslint-disable-next-line no-await-in-loop
					await backend.scroll(op.dx, op.dy);
					break;
			}

			sent += 1;
			maxDrift = Math.max(maxDrift, drift);
			totalDrift += drift;
		}

		await waitUntil(start + compiled.durationMs);
	} finally {
		// Release in reverse press order. Keep going if one release fails, so nothing stays stuck.
		for (const key of [...heldKeys].reverse()) {
			released.push(Key[key]);
			// eslint-disable-next-line no-await-in-loop
			await backend.key(key, false).catch(() => undefined);
		}

		for (const button of heldButtons) {
			released.push(`${button} button`);
			// eslint-disable-next-line no-await-in-loop
			await backend.button(button, false, 1).catch(() => undefined);
		}
	}

	return {
		ok: true,
		planned_ms: compiled.durationMs,
		actual_ms: round1(clock.now() - start),
		events_sent: sent,
		max_drift_ms: round1(maxDrift),
		avg_drift_ms: round1(sent ? totalDrift / sent : 0),
		released_at_end: released,
	};
}

const nutButtons: Record<DragButton, Button> = {left: Button.LEFT, right: Button.RIGHT, middle: Button.MIDDLE};

/**
 * The portable backend (Windows, Linux). Moves are absolute cursor warps, so games that read raw
 * mouse deltas with a locked cursor may not turn; macOS uses sequenceMac.ts instead.
 */
export const nutBackend: InputBackend = {
	position: async () => mouse.getPosition(),
	async moveTo(x, y) {
		await mouse.setPosition(new Point(x, y));
	},
	async key(key, down) {
		await (down ? keyboard.pressKey(key) : keyboard.releaseKey(key));
	},
	async char(char, down) {
		if (down) {
			await keyboard.type(char);
		}
	},
	async button(button, down) {
		await (down ? mouse.pressButton(nutButtons[button]) : mouse.releaseButton(nutButtons[button]));
	},
	async scroll(dx, dy) {
		if (dy) {
			await (dy > 0 ? mouse.scrollDown(dy) : mouse.scrollUp(-dy));
		}

		if (dx) {
			await (dx > 0 ? mouse.scrollRight(dx) : mouse.scrollLeft(-dx));
		}
	},
};

/** playSequence over nut-js, with its per-action auto delays off so they don't skew the timing. */
export async function playWithNut(compiled: CompiledSequence): Promise<SequenceResult> {
	const delays = [mouse.config.autoDelayMs, keyboard.config.autoDelayMs] as const;
	mouse.config.autoDelayMs = 0;
	keyboard.config.autoDelayMs = 0;
	try {
		return await playSequence(compiled, nutBackend);
	} finally {
		[mouse.config.autoDelayMs, keyboard.config.autoDelayMs] = delays;
	}
}
