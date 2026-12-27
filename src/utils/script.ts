import {z} from 'zod';
import {lenient} from './lenient.js';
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

export type ScriptForm = 'steps' | 'code' | 'both';

/**
 * How run_script takes a job: as JavaScript (code, the default), as a step list, or either.
 * COMPUTER_USE_MCP_SCRIPT_FORM picks one. Code is the default because the eval found it took half
 * the calls of step lists, and offering both was worse than code alone (eval/memory/README.md).
 * Saved workflows run in whichever form they were saved in.
 */
export function scriptForm(env: Record<string, string | undefined> = process.env): ScriptForm {
	const v = env.COMPUTER_USE_MCP_SCRIPT_FORM;
	return v === 'steps' || v === 'both' ? v : 'code';
}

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
	'triple_click',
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
	'if',
	'repeat',
	'try',
	'detect',
	'walk_to',
	'save_as',
] as const;

/** Steps that hold other steps. */
export const blockActions = new Set(['if', 'repeat', 'try']);
export const maxRepeatTimes = 50;
export const defaultRepeatTimes = 10;
export const maxRetries = 5;
export const retryDelayMs = 500;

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

const pixelCheckSchema = z.object({
	coordinate: pointOrRef,
	color: z.string().describe('"#rrggbb", or "$name" for a colour saved by a pixel step'),
	tolerance: z.number().int().min(0).max(255).optional().describe(`Max difference per channel, default ${defaultPixelTolerance}`),
}).strict();

/** What if, assert and repeat's until check: text shown (or gone), or a pixel's colour. */
export const conditionSchema = z.object({
	text: z.string().optional(),
	gone: z.boolean().optional(),
	role: z.string().optional(),
	app: z.string().optional(),
	window: z.string().optional(),
	pixel: pixelCheckSchema.optional(),
}).strict();

export type Condition = z.infer<typeof conditionSchema>;

export const scriptStepSchema = z.strictObject({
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
	pixel: pixelCheckSchema.optional().describe('For assert and if: the colour at coordinate must match'),
	any: z.array(z.string().min(1)).min(1).max(10).optional().describe('For wait_for: wait until any of these texts appears; the result names which'),
	patient: z.boolean().optional().describe('For wait_for: wait the full timeout even once the screen stops changing'),
	retry: z.number().int().min(1).max(maxRetries).optional().describe('Try this step again up to this many times if it fails'),
	until: conditionSchema.optional().describe('For repeat: stop once this holds (checked before each pass)'),
	times: z.number().int().min(1).max(maxRepeatTimes).optional().describe(`For repeat: at most this many passes (default ${defaultRepeatTimes})`),
	get then(): z.ZodOptional<z.ZodArray<typeof scriptStepSchema>> {
		return z.array(scriptStepSchema).min(1).optional();
	},
	get else(): z.ZodOptional<z.ZodArray<typeof scriptStepSchema>> {
		return z.array(scriptStepSchema).min(1).optional();
	},
	get steps(): z.ZodOptional<z.ZodArray<typeof scriptStepSchema>> {
		return z.array(scriptStepSchema).min(1).optional();
	},
	get catch(): z.ZodOptional<z.ZodArray<typeof scriptStepSchema>> {
		return z.array(scriptStepSchema).min(1).optional();
	},
	distance: z.number().positive().max(100).optional().describe('For walk_to: stop this close (game units)'),
	press: z.string().optional().describe('For walk_to: a key to press on arrival'),
	timeout: z.number().positive().max(120).optional().describe(`Seconds. For wait_for, how long to wait (default ${defaultWaitForSeconds}); for other steps, a cap on the step`),
	save_as: z.string().regex(/^[A-Za-z_]\w*$/).optional().describe('On find, click_text, wait_for, get_cursor_position: keep the (best) match\'s centre as "$name". On pixel: keep the colour'),
	optional: z.boolean().optional().describe('If this step fails, note it and carry on'),
	note: z.string().max(200).optional().describe('With the overlay on: a short plain-language sentence saying what this step does and why, shown as its caption ("Clicking \'Learn more\' to reach the page it links to"). Without one, a sentence is generated from the step'),
});

export const scriptSchema = z.array(scriptStepSchema).min(1);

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
	save_as: ['text'],
};

export type ValidatedScript = {
	steps: ScriptStep[];
	/** Time the script is certain to take (waits, held keys, sequences), in ms. */
	fixedMs: number;
	usesPerception: boolean;
};

/** The child blocks of a step, with their names: then/else for if, steps for repeat, steps/catch for try. */
export function childBlocks(step: ScriptStep): {name: 'then' | 'else' | 'steps' | 'catch'; steps: ScriptStep[]}[] {
	const blocks: {name: 'then' | 'else' | 'steps' | 'catch'; steps: ScriptStep[]}[] = [];
	for (const name of ['then', 'else', 'steps', 'catch'] as const) {
		const list = step[name];
		if (list) {
			blocks.push({name, steps: list});
		}
	}

	return blocks;
}

/** Every step in document order, nested ones included. */
export function flattenSteps(steps: ScriptStep[]): ScriptStep[] {
	return steps.flatMap((s) => [s, ...childBlocks(s).flatMap((b) => flattenSteps(b.steps))]);
}

/**
 * Check a whole script before anything runs. Throws naming the step ("step 3 (click_text): …", or
 * "step 2.then.0 (key): …" inside a block) on the first problem.
 */
export function validateScript(input: unknown, space: ScreenSpace): ValidatedScript {
	const parsed = scriptSchema.safeParse(lenient(input));
	if (!parsed.success) {
		const issue = parsed.error.issues[0]!;
		const path = issue.path.map(String);
		const where = path.length > 0 && /^\d+$/.test(path[0]!) ? `step ${path.join('.')}` : 'script';
		throw new Error(`run_script: ${where}: ${issue.message}`);
	}

	const steps = parsed.data;
	const total = flattenSteps(steps).length;
	if (total > maxScriptSteps) {
		throw new Error(`run_script: ${total} steps, counting those inside if, repeat and try; the limit is ${maxScriptSteps}`);
	}

	const saved = new Map<string, 'point' | 'color'>();
	let usesPerception = false;

	/** Check a block of steps; returns the time it is certain to take, in ms. */
	const checkBlock = (block: ScriptStep[], prefix: string): number => {
		let blockMs = 0;
		block.forEach((step, i) => {
			const at = `${prefix}${i}`;
			const fail = (message: string): never => {
				throw new Error(`run_script: step ${at} (${step.action}): ${message}`);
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

			const checkCondition = (c: Condition, name: string) => {
				if (Boolean(c.text) === Boolean(c.pixel)) {
					fail(`${name}: give either text (with gone: true for absent) or pixel: {coordinate, color, tolerance?}`);
				}

				if (c.pixel) {
					checkPoint(c.pixel.coordinate, `${name} pixel.coordinate`);
					if (c.pixel.color.startsWith('$')) {
						checkPoint(c.pixel.color, `${name} pixel.color`, 'color');
					} else if (!hexPattern.test(c.pixel.color)) {
						fail(`${name} pixel.color must be "#rrggbb" or "$name", got "${c.pixel.color}"`);
					}
				}

				usesPerception = true;
			};

			const allowed: Record<string, string[]> = {if: ['then', 'else'], repeat: ['steps'], try: ['steps', 'catch']};
			for (const b of childBlocks(step)) {
				if (!allowed[step.action]?.includes(b.name)) {
					fail(`${b.name} belongs on ${Object.entries(allowed).filter(([, names]) => names.includes(b.name)).map(([a]) => a).join(' or ')} steps`);
				}
			}

			checkPoint(step.coordinate, 'coordinate');
			checkPoint(step.start_coordinate, 'start_coordinate');

			if (['key', 'key_down', 'key_up', 'hold_key'].includes(step.action)) {
				try {
					toKeys(step.text!);
				} catch (error) {
					fail(`invalid key "${step.text}": ${(error as Error).message}`);
				}
			}

			let stepMs = 0;
			if (step.action === 'hold_key' || step.action === 'wait') {
				stepMs = step.duration! * 1000;
			} else if (step.action === 'scroll') {
				const [direction = '', amount] = step.text!.toLowerCase().split(':');
				if (!['up', 'down', 'left', 'right'].includes(direction) || (amount !== undefined && !(Number(amount) > 0))) {
					fail('text must be "up", "down", "left" or "right", optionally with ":pixels" (e.g. "down:600")');
				}
			} else if (step.action === 'sequence') {
				try {
					stepMs = compileSequence({tracks: step.tracks!}, space).durationMs;
				} catch (error) {
					fail((error as Error).message);
				}
			} else if (step.action === 'focus_app' && !step.app) {
				fail('app is required');
			} else if (step.action === 'wait_for') {
				if ([step.text, step.any, step.change].filter(Boolean).length !== 1) {
					fail('text (optionally with gone: true), any: ["A", "B"] or change is required, only one of them');
				}

				if (step.save_as && (step.gone || step.change)) {
					fail('save_as needs a wait_for that finds text (not gone or change)');
				}

				if (step.any && step.gone) {
					fail('gone works with text, not any');
				}
			} else if (step.action === 'assert') {
				checkCondition(step, 'assert');
			} else if (step.action === 'if') {
				checkCondition(step, 'if');
				if (!step.then) {
					fail('then: [steps] is required');
				}

				const thenMs = checkBlock(step.then!, `${at}.then.`);
				const elseMs = step.else ? checkBlock(step.else, `${at}.else.`) : 0;
				stepMs = Math.max(thenMs, elseMs);
			} else if (step.action === 'repeat') {
				if (!step.steps) {
					fail('steps: [steps] is required');
				}

				if (step.until) {
					checkCondition(step.until, 'until');
				} else if (!step.times) {
					fail('give until (a condition to stop at) or times');
				}

				stepMs = (step.times ?? defaultRepeatTimes) * checkBlock(step.steps!, `${at}.steps.`);
			} else if (step.action === 'try') {
				if (!step.steps) {
					fail('steps: [steps] is required');
				}

				stepMs = checkBlock(step.steps!, `${at}.steps.`) + (step.catch ? checkBlock(step.catch, `${at}.catch.`) : 0);
			}

			if (!blockActions.has(step.action) && (step.until || step.times)) {
				fail('until and times belong on repeat steps');
			}

			if (step.any && step.action !== 'wait_for') {
				fail('any belongs on wait_for steps');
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

			blockMs += stepMs * (1 + (step.retry ?? 0));
		});
		return blockMs;
	};

	const fixedMs = checkBlock(steps, '');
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

/** One step that ran. `i` is the top-level step; `at` is the full path of a step inside a block ("4.then.1", "6.steps.0#3" for a repeat's 3rd pass). */
export type StepRecord = {
	i: number; at?: string; action: ScriptAction; ms: number; result?: unknown; skipped?: string;
	/** A call from code that failed and whose error the code caught. */
	caught?: string;
};

export type ScriptResult = {
	ok: boolean;
	elapsed_ms: number;
	steps: StepRecord[];
	/** Keys and buttons the script left held, released for you. */
	released?: string[];
	failed_step?: number;
	/** Where inside the failed step's blocks the failure was, e.g. "4.then.1". */
	failed_at?: string;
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
	// What a walk's press did ("Delivered 3"), so a whole errand in one script can be checked from its result
	walk_to: {
		summary: (r) => ({
			...(r.distance === undefined ? {} : {distance: r.distance}), ...(isObject(r.pressed) ? {pressed: r.pressed} : {}),
		}),
	},
	save_as: {summary: (r) => ({saved: r.saved, ...(r.note ? {note: r.note} : {})})},
	detect: {
		summary: (r) => ({
			objects: ((r.objects as {class: string; centre: number[]; distance?: number}[] | undefined) ?? []).slice(0, 8)
				.map((o) => `${o.class} at (${o.centre.join(', ')})${o.distance === undefined ? '' : `, ~${Math.round(o.distance)} away`}`),
		}),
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
/** How often if (with a timeout) checks its condition again. */
const conditionPollMs = 200;

/** A step inside a script failed: carries where, so the result can say "step 4.then.1". */
class BlockFailure extends Error {
	constructor(readonly top: number, readonly at: string, readonly action: ScriptAction, message: string, readonly script = false) {
		super(message);
	}
}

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
export async function runScript(script: ValidatedScript, deps: ScriptDeps, opts: RunOptions = {}): Promise<ScriptResult> {
	const run = await startRun(deps, opts, script.steps.length);
	let failure: RunFailure | undefined;
	try {
		await run.runBlock(script.steps, '', undefined);
	} catch (error) {
		if (!(error instanceof BlockFailure)) {
			throw error;
		}

		failure = {
			i: error.top, at: error.at, action: error.action, error: error.message,
		};
	}

	return run.finish(failure);
}

export type RunOptions = {
	onFailScreenshot?: boolean | undefined;
	maxMs?: number;
	/** Pause after each step that didn't stop the script (demo pace), so its caption can be read. */
	paceMs?: number | undefined;
	/** Pause before the first step and after the outcome is shown. */
	holdMs?: number | undefined;
	/** Return ui_tree steps' text with the result (default). Code gets it as a value instead. */
	keepTrees?: boolean | undefined;
};

/** What stopped a run: the step (top-level index and full path) and why. A code error has no action. */
export type RunFailure = {i?: number | undefined; at?: string | undefined; action?: ScriptAction | undefined; error: string};

export {BlockFailure, Deadline};

/**
 * The state of one run (saved values, held keys, records, the clock) and how to run steps in it.
 * runScript drives it with a step list; runCode (scriptCode.ts) with calls from JavaScript.
 */
export async function startRun(deps: ScriptDeps, opts: RunOptions, total: number) {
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

	deps.onStart?.(total);
	await pause(opts.holdMs);
	const saved = new Map<string, Saved>();
	const heldKeys: string[] = [];
	let leftHeld = false;
	const records: StepRecord[] = [];
	const trees: {i: number; text: string}[] = [];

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

	/** Whether a condition (if, assert, until) holds now. */
	const holds = async (c: Condition, cap: number, timedOut: () => Deadline): Promise<{ok: boolean; detail: string}> => {
		if (c.pixel) {
			const coordinate = resolvePoint(c.pixel.coordinate)!;
			let {color} = c.pixel;
			if (color.startsWith('$')) {
				const name = refPattern.exec(color)![1]!;
				color = saved.get(name)?.color ?? (() => {
					throw new Error(`"$${name}" has no value: the step that saves it failed`);
				})();
			}

			const hex = await withTimeout(deps.pixelHex(coordinate), cap, timedOut);
			const tolerance = c.pixel.tolerance ?? defaultPixelTolerance;
			const want = color.startsWith('#') ? color.toLowerCase() : `#${color.toLowerCase()}`;
			return {ok: colorsMatch(hex, want, tolerance), detail: `pixel at (${coordinate.join(', ')}) is ${hex}, expected ${want} (±${tolerance})`};
		}

		const shown = await withTimeout(deps.textShown({
			action: 'assert', text: c.text, gone: c.gone, role: c.role, app: c.app, window: c.window,
		} as ResolvedStep), cap, timedOut);
		return {ok: shown !== Boolean(c.gone), detail: `"${c.text}" ${shown ? (c.gone ? 'is still shown' : 'is shown') : 'is not shown'}`};
	};

	const runStep = async (step: ScriptStep, i: number, remainingMs: number, at = String(i)): Promise<unknown> => {
		const r = resolve(step);
		const label = `step ${at} (${step.action})`;
		const cap = Math.min(remainingMs, step.timeout && step.action !== 'wait_for' ? step.timeout * 1000 : Infinity);
		const timedOut = () => (cap < remainingMs
			? new Deadline(`${label} took longer than its timeout of ${step.timeout} s`)
			: new Deadline(`the script reached its ${maxMs / 1000} s limit during ${label}`, true));

		if (step.action === 'assert') {
			const {ok, detail} = await holds(step, cap, timedOut);
			if (!ok) {
				throw new Error(`assert failed: ${detail}`);
			}

			return {passed: true};
		}

		if (step.action === 'if') {
			// With a timeout, wait up to that long for the condition before taking the else branch
			const waitUntil = deps.now() + Math.min((step.timeout ?? 0) * 1000, remainingMs);
			let met = (await holds(step, remainingMs, timedOut)).ok;
			while (!met && deps.now() < waitUntil) {
				// eslint-disable-next-line no-await-in-loop
				await sleep(conditionPollMs);
				// eslint-disable-next-line no-await-in-loop
				met = (await holds(step, remainingMs, timedOut)).ok;
			}

			const branch = met ? step.then : step.else;
			if (branch) {
				await runBlock(branch, `${at}.${met ? 'then' : 'else'}.`, undefined);
			}

			return {branch: met ? 'then' : (step.else ? 'else' : 'none')};
		}

		if (step.action === 'repeat') {
			const times = step.times ?? defaultRepeatTimes;
			for (let pass = 0; pass < times; pass++) {
				// eslint-disable-next-line no-await-in-loop
				if (step.until && (await holds(step.until, remainingMs, timedOut)).ok) {
					return {passes: pass};
				}

				// eslint-disable-next-line no-await-in-loop
				await runBlock(step.steps!, `${at}.steps.`, pass + 1);
			}

			if (step.until) {
				const last = await holds(step.until, remainingMs, timedOut);
				if (!last.ok) {
					throw new Error(`repeat ran ${times} times and its until still doesn't hold: ${last.detail}`);
				}
			}

			return {passes: times};
		}

		if (step.action === 'try') {
			try {
				await runBlock(step.steps!, `${at}.steps.`, undefined);
				return {caught: false};
			} catch (error) {
				if (error instanceof Deadline && error.script) {
					throw error;
				}

				const message = error instanceof BlockFailure ? `${error.at}: ${error.message}` : (error as Error).message;
				if (step.catch) {
					await runBlock(step.catch, `${at}.catch.`, undefined);
				}

				return {caught: message};
			}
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

	/**
	 * Run one step with its retries, saving and recording it, and return what its action returned
	 * (undefined when an optional step was skipped). Throws a BlockFailure if it fails and isn't optional.
	 */
	const runOne = async (step: ScriptStep, top: number, at: string): Promise<unknown> => {
		const s0 = deps.now();
		try {
			for (let attempt = 0; ; attempt++) {
				const remainingMs = maxMs - (deps.now() - t0 - pausedMs);
				if (remainingMs <= 0) {
					throw new Deadline(`the script reached its ${maxMs / 1000} s limit before step ${at}`, true);
				}

				try {
					deps.onStep?.(top, total, step);
					// eslint-disable-next-line no-await-in-loop
					const raw = await runStep(step, top, remainingMs, at);
					if (step.save_as) {
						const v = savedValue(step.action, raw);
						if (!v) {
							throw new Error(`nothing matched "${step.text ?? step.any?.join('" or "')}", so there is nothing to save as "$${step.save_as}"`);
						}

						saved.set(step.save_as, v);
					}

					const record: StepRecord = {
						i: top, ...(at === String(top) ? {} : {at}), action: step.action, ms: Math.round(deps.now() - s0),
					};
					if (step.action === 'ui_tree' && typeof raw === 'string') {
						trees.push({i: top, text: clip(raw, maxTreeChars)});
						record.result = 'ui_tree text below';
					} else {
						const result = ['assert', 'if', 'repeat', 'try'].includes(step.action) ? raw : summarize(step.action, raw);
						if (result !== undefined) {
							record.result = attempt > 0 ? {...(result as object), attempts: attempt + 1} : result;
						} else if (attempt > 0) {
							record.result = {attempts: attempt + 1};
						}
					}

					records.push(record);
					return raw;
				} catch (error) {
					// A failure inside a block has already been through its own step's retries
					const retryable = !(error instanceof BlockFailure) && !(error instanceof Deadline && error.script);
					if (!retryable || attempt >= (step.retry ?? 0)) {
						throw error;
					}

					// eslint-disable-next-line no-await-in-loop
					await sleep(retryDelayMs);
				}
			}
		} catch (error) {
			if (error instanceof BlockFailure) {
				throw error;
			}

			const {message} = error as Error;
			if (!step.optional || (error instanceof Deadline && error.script)) {
				throw new BlockFailure(top, at, step.action, message, error instanceof Deadline && error.script);
			}

			records.push({
				i: top, ...(at === String(top) ? {} : {at}), action: step.action, ms: Math.round(deps.now() - s0), skipped: message,
			});
			return undefined;
		}
	};

	/** Run a block of steps; `prefix` is its path ("4.then."), `pass` a repeat's pass number. */
	const runBlock = async (block: ScriptStep[], prefix: string, pass: number | undefined): Promise<void> => {
		for (const [j, step] of block.entries()) {
			const at = `${prefix}${j}${pass === undefined ? '' : `#${pass}`}`;
			const top = Number(prefix.split('.')[0] || j);
			// eslint-disable-next-line no-await-in-loop
			await runOne(step, prefix ? top : j, at);
			if (prefix) {
				continue;
			}

			// eslint-disable-next-line no-await-in-loop
			await pause(opts.paceMs);
		}
	};

	/** Release what's held, report, and hold the outcome on screen. `extra` is merged into the result. */
	const finish = async (failure: RunFailure | undefined, extra: Partial<ScriptResult> = {}): Promise<ScriptResult> => {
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
			elapsed_ms: elapsed(), steps: records, trees, ...(released.length ? {released} : {}), ...extra,
		};
		const done = async (result: ScriptResult) => {
			deps.onEnd?.(result);
			await pause(opts.holdMs);
			result.elapsed_ms = elapsed();
			if (pausedMs > 0) {
				result.paused_ms = Math.round(pausedMs);
			}

			return result;
		};

		if (!failure) {
			return done({ok: true, ...base});
		}

		const result: ScriptResult = {
			ok: false,
			...(failure.i === undefined ? {} : {failed_step: failure.i}),
			...(failure.at === undefined || failure.at === String(failure.i) ? {} : {failed_at: failure.at}),
			...(failure.action ? {failed_action: failure.action} : {}),
			error: failure.error,
			steps_done: records.filter((r) => !r.skipped).length,
			...base,
		};
		result.fail_tree = await deps.failureTree().then((t) => clip(t, maxFailTreeChars), (error: unknown) => `(ui_tree unavailable: ${(error as Error).message})`);

		if (opts.onFailScreenshot && deps.screenshot) {
			result.fail_screenshot = await deps.screenshot().catch(() => undefined);
		}

		return done(result);
	};

	return {
		runOne, runBlock, finish, pause, records, remainingMs: () => maxMs - (deps.now() - t0 - pausedMs), maxMs,
	};
}
