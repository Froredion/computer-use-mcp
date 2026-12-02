import {z} from 'zod';
import {toKeys} from './xdotoolStringToKeys.js';
import {toLogicalPoint, type ScreenSpace} from './scaling.js';
import {compileSequence, sequenceSchema} from './sequence.js';

/*
 * run_script: a whole GUI job (input and image-free perception) run locally in one tool call.
 *
 * The model plans the steps once; they run back to back here with no model round trip between
 * them, which is where nearly all the time of a step-per-call job goes. The script is validated
 * up front (actions, required fields, coordinates, references, caps), then run in order. The first
 * failing step that isn't `optional` stops it; keys and buttons it left held are released either way.
 *
 * Everything here is pure or goes through `ScriptDeps`, so the runner is unit-tested with fakes;
 * tools/computer.ts supplies the real actions.
 */

export const maxScriptSteps = 200;
export const maxScriptMs = 120_000;
/** Cap on one ui_tree's text in a script result, and on the tree returned after a failure. */
export const maxTreeChars = 12_000;
export const maxFailTreeChars = 6000;
export const defaultWaitForSeconds = 10;
export const defaultPixelTolerance = 8;

export const scriptActions = [
	'key',
	'type',
	'key_down',
	'key_up',
	'hold_key',
	'mouse_move',
	'mouse_move_relative',
	'left_click',
	'right_click',
	'middle_click',
	'double_click',
	'left_click_drag',
	'right_click_drag',
	'middle_click_drag',
	'left_mouse_down',
	'left_mouse_up',
	'scroll',
	'wait',
	'get_cursor_position',
	'sequence',
	'ui_tree',
	'find',
	'click_text',
	'wait_for',
	'pixel',
	'focus_app',
	'open',
	'clipboard_get',
	'clipboard_set',
	'paste',
	'app_script',
	'assert',
] as const;

export type ScriptAction = typeof scriptActions[number];

const perceptionActions = new Set<ScriptAction>(['ui_tree', 'find', 'click_text', 'wait_for', 'pixel', 'focus_app']);
/** Steps whose value `save_as` keeps, and what it holds. */
const savable: Partial<Record<ScriptAction, 'point' | 'color'>> = {
	find: 'point', click_text: 'point', wait_for: 'point', get_cursor_position: 'point', pixel: 'color',
};

const refPattern = /^\$([A-Za-z_]\w*)(?:\.(center|hex))?$/;
const refSchema = z.string().regex(refPattern, 'a reference like "$name" or "$name.center"');
const point = z.array(z.number()).length(2);
const pointOrRef = z.union([point, refSchema]);

export const scriptStepSchema = z.object({
	action: z.enum(scriptActions),
	text: z.string().optional().describe('Key/combo (key, key_down, key_up, hold_key), text (type), scroll direction ("down:600"), or the text to look for (find, click_text, wait_for, assert)'),
	coordinate: pointOrRef.optional().describe('(x, y) in screenshot pixels, or a saved point "$name"'),
	start_coordinate: pointOrRef.optional().describe('Where a *_click_drag starts'),
	offset: point.optional().describe('(dx, dy), for mouse_move_relative; on click_text, click this far from the match\'s centre'),
	duration: z.number().positive().max(10).optional().describe('Seconds, for wait and hold_key'),
	tracks: sequenceSchema.shape.tracks.optional().describe('For sequence: run_sequence tracks, played with the same timing'),
	app: z.string().optional(),
	language: z.enum(['applescript', 'jxa', 'powershell']).optional().describe('For app_script'),
	window: z.string().optional(),
	role: z.string().optional(),
	index: z.number().int().min(0).optional(),
	button: z.enum(['left', 'right', 'middle', 'double']).optional().describe('For click_text'),
	gone: z.boolean().optional().describe('For wait_for and assert with text: the text must be absent'),
	change: z.object({region: z.array(z.number()).length(4).optional()}).strict().optional().describe('For wait_for'),
	pixel: z.object({
		coordinate: pointOrRef,
		color: z.string().describe('"#rrggbb", or "$name" for a colour saved by a pixel step'),
		tolerance: z.number().int().min(0).max(255).optional().describe(`Max difference per channel, default ${defaultPixelTolerance}`),
	}).strict().optional().describe('For assert: the colour at coordinate must match'),
	timeout: z.number().positive().max(120).optional().describe(`Seconds. For wait_for, how long to wait (default ${defaultWaitForSeconds}); for other steps, a cap on the step`),
	save_as: z.string().regex(/^[A-Za-z_]\w*$/).optional().describe('On find, click_text, wait_for, get_cursor_position: keep the (best) match\'s centre as "$name". On pixel: keep the colour'),
	optional: z.boolean().optional().describe('If this step fails, note it and carry on'),
	note: z.string().max(200).optional().describe('With the overlay on: a short plain-language sentence saying what this step does and why, shown as its caption ("Clicking \'Learn more\' to reach the page it links to"). Without one, a sentence is generated from the step'),
}).strict();

export const scriptSchema = z.array(scriptStepSchema).min(1).max(maxScriptSteps);

export type ScriptStep = z.infer<typeof scriptStepSchema>;
/** A step with its references replaced by values, as handed to `ScriptDeps.act`. */
export type ResolvedStep = Omit<ScriptStep, 'coordinate' | 'start_coordinate' | 'pixel'> & {
	coordinate?: [number, number];
	start_coordinate?: [number, number];
	pixel?: {coordinate: [number, number]; color: string; tolerance?: number | undefined};
};

const isRef = (v: unknown): v is string => typeof v === 'string';
const hexPattern = /^#?[\da-f]{6}$/i;

/** What a script step needs on top of the action: key names that must parse, coordinate fields to check. */
const required: Partial<Record<ScriptAction, ('text' | 'coordinate' | 'duration' | 'offset' | 'tracks')[]>> = {
	key: ['text'],
	type: ['text'],
	key_down: ['text'],
	key_up: ['text'],
	hold_key: ['text', 'duration'],
	mouse_move: ['coordinate'],
	mouse_move_relative: ['offset'],
	left_click_drag: ['coordinate'],
	right_click_drag: ['coordinate'],
	middle_click_drag: ['coordinate'],
	scroll: ['coordinate', 'text'],
	wait: ['duration'],
	sequence: ['tracks'],
	find: ['text'],
	click_text: ['text'],
	pixel: ['coordinate'],
	open: ['text'],
	clipboard_set: ['text'],
	paste: ['text'],
	app_script: ['text'],
};

export type ValidatedScript = {
	steps: ScriptStep[];
	/** Time the script is certain to take (waits, held keys, sequences), in ms. */
	fixedMs: number;
	usesPerception: boolean;
};

/**
 * Check a whole script before anything runs. Throws naming the step ("step 3 (click_text): …") on
 * the first problem.
 */
export function validateScript(input: unknown, space: ScreenSpace): ValidatedScript {
	const parsed = scriptSchema.safeParse(input);
	if (!parsed.success) {
		const issue = parsed.error.issues[0]!;
		const [i, ...rest] = issue.path;
		const where = typeof i === 'number' ? `step ${i}${rest.length ? `.${rest.join('.')}` : ''}` : 'script';
		throw new Error(`run_script: ${where}: ${issue.message}`);
	}

	const steps = parsed.data;
	const saved = new Map<string, 'point' | 'color'>();
	let fixedMs = 0;
	let usesPerception = false;

	steps.forEach((step, i) => {
		const fail = (message: string): never => {
			throw new Error(`run_script: step ${i} (${step.action}): ${message}`);
		};

		for (const field of required[step.action] ?? []) {
			if (step[field] === undefined) {
				fail(`${field} is required`);
			}
		}

		const checkPoint = (v: number[] | string | undefined, name: string, kind: 'point' | 'color' = 'point') => {
			if (v === undefined) {
				return;
			}

			if (isRef(v)) {
				const [, ref, field] = refPattern.exec(v)!;
				const has = saved.get(ref!);
				if (!has) {
					fail(`${name} refers to "$${ref}", which no earlier step saves (save_as)`);
				}

				if (has !== kind || (field && field !== (kind === 'point' ? 'center' : 'hex'))) {
					fail(`${name}: "$${ref}" holds a ${has === 'point' ? 'point ("$name" or "$name.center")' : 'colour ("$name" or "$name.hex")'}`);
				}

				return;
			}

			try {
				toLogicalPoint(v as [number, number], name, space);
			} catch (error) {
				fail((error as Error).message);
			}
		};

		checkPoint(step.coordinate, 'coordinate');
		checkPoint(step.start_coordinate, 'start_coordinate');

		if (['key', 'key_down', 'key_up', 'hold_key'].includes(step.action)) {
			try {
				toKeys(step.text!);
			} catch (error) {
				fail(`invalid key "${step.text}": ${(error as Error).message}`);
			}
		}

		if (step.action === 'hold_key' || step.action === 'wait') {
			fixedMs += step.duration! * 1000;
		} else if (step.action === 'scroll') {
			const [direction = '', amount] = step.text!.toLowerCase().split(':');
			if (!['up', 'down', 'left', 'right'].includes(direction) || (amount !== undefined && !(Number(amount) > 0))) {
				fail('text must be "up", "down", "left" or "right", optionally with ":pixels" (e.g. "down:600")');
			}
		} else if (step.action === 'sequence') {
			try {
				fixedMs += compileSequence({tracks: step.tracks!}, space).durationMs;
			} catch (error) {
				fail((error as Error).message);
			}
		} else if (step.action === 'focus_app' && !step.app) {
			fail('app is required');
		} else if (step.action === 'wait_for') {
			if (!step.text && !step.change) {
				fail('text (optionally with gone: true) or change is required');
			}

			if (step.save_as && (step.gone || step.change)) {
				fail('save_as needs a wait_for that finds text (not gone or change)');
			}
		} else if (step.action === 'assert') {
			if (Boolean(step.text) === Boolean(step.pixel)) {
				fail('give either text (with gone: true to require it absent) or pixel: {coordinate, color, tolerance?}');
			}

			if (step.pixel) {
				checkPoint(step.pixel.coordinate, 'pixel.coordinate');
				if (step.pixel.color.startsWith('$')) {
					checkPoint(step.pixel.color, 'pixel.color', 'color');
				} else if (!hexPattern.test(step.pixel.color)) {
					fail(`pixel.color must be "#rrggbb" or "$name", got "${step.pixel.color}"`);
				}
			}

			usesPerception = true;
		}

		if (perceptionActions.has(step.action)) {
			usesPerception = true;
		}

		if (step.save_as) {
			const kind = savable[step.action] ?? fail('save_as works on find, click_text, wait_for, get_cursor_position and pixel');
			if (saved.has(step.save_as)) {
				fail(`"$${step.save_as}" is already saved by an earlier step; use another name`);
			}

			saved.set(step.save_as, kind);
		}
	});

	if (fixedMs > maxScriptMs) {
		throw new Error(`run_script: its waits, held keys and sequences add up to ${Math.round(fixedMs) / 1000} s; the limit is ${maxScriptMs / 1000} s`);
	}

	return {steps, fixedMs, usesPerception};
}

/** The real actions, supplied by the tool. Coordinates are screenshot pixels. */
export type ScriptDeps = {
	/** Run one action. Returns the action's data (find's matches, pixel's hex, ui_tree's text…), or undefined. */
	act(step: ResolvedStep, timeoutMs: number): Promise<unknown>;
	/** Whether text is shown now (Accessibility, then OCR). */
	textShown(step: ResolvedStep): Promise<boolean>;
	pixelHex(coordinate: [number, number]): Promise<string>;
	releaseKey(text: string): Promise<void>;
	releaseLeftButton(): Promise<void>;
	/** ui_tree of the frontmost window, for the failure report. */
	failureTree(): Promise<string>;
	screenshot?(): Promise<{data: string; mimeType: string}>;
	/** Told before the start hold (for the overlay's goal banner). Must not throw. */
	onStart?(total: number): void;
	/** Told as each step starts (for the overlay's step caption). Must not throw. */
	onStep?(i: number, total: number, step: ScriptStep): void;
	/** Told once the script has finished, before the end hold (for the overlay's outcome). Must not throw. */
	onEnd?(result: ScriptResult): void;
	/** Pause for the demo pace; defaults to a timer. */
	sleep?(ms: number): Promise<void>;
	now(): number;
};

export type StepRecord = {i: number; action: ScriptAction; ms: number; result?: unknown; skipped?: string};

export type ScriptResult = {
	ok: boolean;
	elapsed_ms: number;
	steps: StepRecord[];
	/** Keys and buttons the script left held, released for you. */
	released?: string[];
	failed_step?: number;
	failed_action?: ScriptAction;
	error?: string;
	steps_done?: number;
	/** Time spent in demo-pace pauses (pace_ms, hold_ms), included in elapsed_ms. */
	paused_ms?: number;
	/** ui_tree text from steps, keyed by step index; returned outside the JSON. */
	trees: {i: number; text: string}[];
	fail_tree?: string;
	fail_screenshot?: {data: string; mimeType: string} | undefined;
};

type Saved = {point?: [number, number]; color?: string};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters cut)` : s);

/** Parse "#rrggbb" and compare per channel. */
export function colorsMatch(a: string, b: string, tolerance: number): boolean {
	const rgb = (h: string) => {
		const hex = h.replace('#', '');
		return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16));
	};

	const [x, y] = [rgb(a), rgb(b)];
	return x.every((v, i) => Math.abs(v - y[i]!) <= tolerance);
}

type Match = {text?: unknown; role?: unknown; center: [number, number]; value?: unknown; source?: unknown};
const brief = (m: Match) => ({
	text: m.text, ...(m.role ? {role: m.role} : {}), center: m.center, ...(m.value === undefined ? {} : {value: m.value}),
	// Worth knowing: the app didn't expose this through Accessibility
	...(m.source === 'ocr' ? {source: 'ocr'} : {}),
});

/** Per action: the short form of its output kept in the result, and the value save_as keeps. */
const outputs: Partial<Record<ScriptAction, {summary(r: Record<string, unknown>): unknown; save?(r: Record<string, unknown>): Saved | undefined}>> = {
	clipboard_get: {summary: (r) => ({text: clip(typeof r.text === 'string' ? r.text : '', 2000)})},
	app_script: {summary: (r) => ({output: r.output, ...(r.truncated ? {truncated: true} : {})})},
	open: {summary: (r) => ({opened: r.opened, kind: r.kind})},
	find: {
		summary(r) {
			const matches = (r.matches as Match[] | undefined) ?? [];
			return {count: matches.length + ((r.more as number | undefined) ?? 0), matches: matches.slice(0, 3).map(brief)};
		},
		save(r) {
			const m = (r.matches as Match[] | undefined)?.[0];
			return m && {point: m.center};
		},
	},
	click_text: {
		summary: (r) => ({...brief(r.clicked as Match), method: r.method}),
		save: (r) => ({point: (r.clicked as Match).center}),
	},
	wait_for: {
		summary: (r) => ({met: r.met, elapsed_ms: r.elapsed_ms, ...(r.match ? brief(r.match as Match) : {})}),
		save: (r) => (r.match ? {point: (r.match as Match).center} : undefined),
	},
	pixel: {
		summary: (r) => ({hex: r.hex}),
		save: (r) => ({color: r.hex as string}),
	},
	get_cursor_position: {
		summary: (r) => ({x: r.x, y: r.y}),
		save: (r) => ({point: [r.x as number, r.y as number]}),
	},
	sequence: {
		summary: (r) => ({
			actual_ms: r.actual_ms, max_drift_ms: r.max_drift_ms, ...((r.released_at_end as string[] | undefined)?.length ? {released_at_end: r.released_at_end} : {}),
		}),
	},
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The short form of an action's output kept in the result, or undefined for actions that return nothing worth keeping. */
export function summarize(action: ScriptAction, raw: unknown): unknown {
	return isObject(raw) ? outputs[action]?.summary(raw) : undefined;
}

function savedValue(action: ScriptAction, raw: unknown): Saved | undefined {
	return isObject(raw) ? outputs[action]?.save?.(raw) : undefined;
}

/** A step ran out of time; `script` when it was the whole script's limit, which `optional` doesn't excuse. */
class Deadline extends Error {
	constructor(message: string, readonly script = false) {
		super(message);
	}
}

async function withTimeout<T>(p: Promise<T>, ms: number, deadline: () => Deadline): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(deadline());
		}, Math.max(0, ms));
	});
	try {
		return await Promise.race([p, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Run a validated script. Never throws for a failing step: the result says which step failed and
 * why, with the frontmost window's ui_tree so the model can recover in one more call.
 */
export async function runScript(
	script: ValidatedScript,
	deps: ScriptDeps,
	opts: {
		onFailScreenshot?: boolean | undefined;
		maxMs?: number;
		/** Pause after each step that didn't stop the script (demo pace), so its caption can be read. */
		paceMs?: number | undefined;
		/** Pause before the first step and after the outcome is shown. */
		holdMs?: number | undefined;
	} = {},
): Promise<ScriptResult> {
	const maxMs = opts.maxMs ?? maxScriptMs;
	const t0 = deps.now();
	const elapsed = () => Math.round(deps.now() - t0);
	// Demo pauses are not the script's time: they count toward no step's or the script's limit
	let pausedMs = 0;
	const sleep = deps.sleep ?? (async (ms: number) => new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	}));
	const pause = async (ms: number | undefined) => {
		if (!ms || ms <= 0) {
			return;
		}

		const p0 = deps.now();
		await sleep(ms);
		pausedMs += deps.now() - p0;
	};

	const total = script.steps.length;
	deps.onStart?.(total);
	await pause(opts.holdMs);
	const saved = new Map<string, Saved>();
	const heldKeys: string[] = [];
	let leftHeld = false;
	const records: StepRecord[] = [];
	const trees: {i: number; text: string}[] = [];
	let failure: {i: number; action: ScriptAction; error: string} | undefined;

	const resolvePoint = (v: number[] | string | undefined): [number, number] | undefined => {
		if (!isRef(v)) {
			return v as [number, number] | undefined;
		}

		const name = refPattern.exec(v)![1]!;
		const p = saved.get(name)?.point;
		if (!p) {
			throw new Error(`"$${name}" has no value: the step that saves it failed or found nothing`);
		}

		return p;
	};

	const resolve = (step: ScriptStep): ResolvedStep => {
		const {coordinate, start_coordinate: start, pixel, ...rest} = step;
		const out: ResolvedStep = {...rest};
		const c = resolvePoint(coordinate);
		const s = resolvePoint(start);
		if (c) {
			out.coordinate = c;
		}

		if (s) {
			out.start_coordinate = s;
		}

		if (pixel) {
			let {color} = pixel;
			if (color.startsWith('$')) {
				const name = refPattern.exec(color)![1]!;
				color = saved.get(name)?.color ?? (() => {
					throw new Error(`"$${name}" has no value: the step that saves it failed`);
				})();
			}

			out.pixel = {coordinate: resolvePoint(pixel.coordinate)!, color, tolerance: pixel.tolerance};
		}

		return out;
	};

	const runStep = async (step: ScriptStep, i: number, remainingMs: number): Promise<unknown> => {
		const r = resolve(step);
		const label = `step ${i} (${step.action})`;
		const cap = Math.min(remainingMs, step.timeout && step.action !== 'wait_for' ? step.timeout * 1000 : Infinity);
		const timedOut = () => (cap < remainingMs
			? new Deadline(`${label} took longer than its timeout of ${step.timeout} s`)
			: new Deadline(`the script reached its ${maxMs / 1000} s limit during ${label}`, true));

		if (step.action === 'assert') {
			if (r.pixel) {
				const hex = await withTimeout(deps.pixelHex(r.pixel.coordinate), cap, timedOut);
				const tolerance = r.pixel.tolerance ?? defaultPixelTolerance;
				const want = r.pixel.color.startsWith('#') ? r.pixel.color.toLowerCase() : `#${r.pixel.color.toLowerCase()}`;
				if (!colorsMatch(hex, want, tolerance)) {
					throw new Error(`assert failed: pixel at (${r.pixel.coordinate.join(', ')}) is ${hex}, expected ${want} (±${tolerance})`);
				}

				return {passed: true, hex};
			}

			const shown = await withTimeout(deps.textShown(r), cap, timedOut);
			if (shown === Boolean(step.gone)) {
				throw new Error(`assert failed: "${step.text}" ${step.gone ? 'is still shown' : 'is not shown'}`);
			}

			return {passed: true};
		}

		if (step.action === 'wait_for') {
			// Its own timeout is how long to wait, clamped to what's left of the script
			const waitMs = Math.min((step.timeout ?? defaultWaitForSeconds) * 1000, remainingMs);
			r.timeout = waitMs / 1000;
			return withTimeout(deps.act(r, waitMs), waitMs + 5000, () => new Deadline(`${label} did not return`, waitMs >= remainingMs));
		}

		// Track what's held before sending, so a step that fails partway still gets released
		if (step.action === 'key_down' && !heldKeys.includes(step.text!)) {
			heldKeys.push(step.text!);
		} else if (step.action === 'left_mouse_down') {
			leftHeld = true;
		}

		const out = await withTimeout(deps.act(r, cap), cap, timedOut);
		if (step.action === 'key_up' && heldKeys.includes(step.text!)) {
			heldKeys.splice(heldKeys.indexOf(step.text!), 1);
		} else if (step.action === 'left_mouse_up') {
			leftHeld = false;
		}

		return out;
	};

	for (const [i, step] of script.steps.entries()) {
		const s0 = deps.now();
		const remainingMs = maxMs - (s0 - t0 - pausedMs);
		try {
			if (remainingMs <= 0) {
				throw new Deadline(`the script reached its ${maxMs / 1000} s limit before step ${i}`, true);
			}

			deps.onStep?.(i, total, step);
			// eslint-disable-next-line no-await-in-loop
			const raw = await runStep(step, i, remainingMs);
			if (step.save_as) {
				const v = savedValue(step.action, raw);
				if (!v) {
					throw new Error(`nothing matched "${step.text}", so there is nothing to save as "$${step.save_as}"`);
				}

				saved.set(step.save_as, v);
			}

			const record: StepRecord = {i, action: step.action, ms: Math.round(deps.now() - s0)};
			if (step.action === 'ui_tree' && typeof raw === 'string') {
				trees.push({i, text: clip(raw, maxTreeChars)});
				record.result = 'ui_tree text below';
			} else {
				const result = step.action === 'assert' ? raw : summarize(step.action, raw);
				if (result !== undefined) {
					record.result = result;
				}
			}

			records.push(record);
		} catch (error) {
			const {message} = error as Error;
			if (!step.optional || (error instanceof Deadline && error.script)) {
				failure = {i, action: step.action, error: message};
				break;
			}

			records.push({
				i, action: step.action, ms: Math.round(deps.now() - s0), skipped: message,
			});
		}

		// eslint-disable-next-line no-await-in-loop
		await pause(opts.paceMs);
	}

	// Release what the script left held, in reverse order; a failing release doesn't stop the rest
	const released: string[] = [];
	for (const key of [...heldKeys].reverse()) {
		// eslint-disable-next-line no-await-in-loop
		await deps.releaseKey(key).catch(() => undefined);
		released.push(key);
	}

	if (leftHeld) {
		await deps.releaseLeftButton().catch(() => undefined);
		released.push('left button');
	}

	const base = {
		elapsed_ms: elapsed(), steps: records, trees, ...(released.length ? {released} : {}),
	};
	const finish = async (result: ScriptResult) => {
		deps.onEnd?.(result);
		await pause(opts.holdMs);
		result.elapsed_ms = elapsed();
		if (pausedMs > 0) {
			result.paused_ms = Math.round(pausedMs);
		}

		return result;
	};

	if (!failure) {
		return finish({ok: true, ...base});
	}

	const result: ScriptResult = {
		ok: false,
		failed_step: failure.i,
		failed_action: failure.action,
		error: failure.error,
		steps_done: records.filter((r) => !r.skipped).length,
		...base,
	};
	result.fail_tree = await deps.failureTree().then((t) => clip(t, maxFailTreeChars), (error: unknown) => `(ui_tree unavailable: ${(error as Error).message})`);

	if (opts.onFailScreenshot && deps.screenshot) {
		result.fail_screenshot = await deps.screenshot().catch(() => undefined);
	}

	return finish(result);
}
