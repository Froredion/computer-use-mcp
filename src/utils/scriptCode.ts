import vm from 'node:vm';
import {Worker} from 'node:worker_threads';
import type {ScreenSpace} from './scaling.js';
import {
	BlockFailure, blockActions, scriptActions, startRun, validateScript,
	type RunFailure, type RunOptions, type ScriptAction, type ScriptDeps, type ScriptResult, type ScriptStep, type ValidatedScript,
} from './script.js';

/*
 * run_script with code: the job as JavaScript instead of a step list.
 *
 * Every action is a function (`await click_text("Save")`, `const hits = await find("Inbox")`), so the
 * model branches, loops, retries and computes with the language it already writes, instead of nesting
 * if/repeat/try steps. Each call goes through the same runner as a script's steps (startRun in
 * script.ts): the same checks, timeouts, tracing, overlay captions, and keys and buttons released at
 * the end.
 *
 * The code runs in a worker thread, in a context with only these functions (no require, process or
 * timers), so a runaway loop is ended by terminating the worker rather than hanging the server. This
 * keeps the code to the job; it is not a security boundary, and doesn't need to be: app_script already
 * runs anything with the user's access.
 */

export const maxCodeChars = 20_000;
/** Actions one run may make; the 120 s limit usually comes first. */
export const maxCodeCalls = 500;
const maxLogs = 100;
const maxLogChars = 2000;
const maxReturnChars = 8000;

/** Per action, the fields its positional arguments fill, in order. A trailing plain object gives any other field. */
export const positionalFields: Record<Exclude<ScriptAction, 'if' | 'repeat' | 'try'>, string[]> = {
	key: ['text'],
	type: ['text'],
	key_down: ['text'],
	key_up: ['text'],
	hold_key: ['text', 'duration'],
	mouse_move: ['coordinate'],
	mouse_move_relative: ['offset'],
	left_click: ['coordinate'],
	right_click: ['coordinate'],
	middle_click: ['coordinate'],
	double_click: ['coordinate'],
	triple_click: ['coordinate'],
	left_click_drag: ['coordinate'],
	right_click_drag: ['coordinate'],
	middle_click_drag: ['coordinate'],
	left_mouse_down: [],
	left_mouse_up: [],
	scroll: ['coordinate', 'text'],
	wait: ['duration'],
	get_cursor_position: [],
	sequence: ['tracks'],
	ui_tree: [],
	find: ['text'],
	click_text: ['text'],
	wait_for: ['text'],
	pixel: ['coordinate'],
	focus_app: ['app'],
	open: ['text'],
	clipboard_get: [],
	clipboard_set: ['text'],
	paste: ['text'],
	app_script: ['text'],
	assert: ['text'],
	detect: [],
	walk_to: ['text'],
	save_as: ['text'],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** What a call returns to the code: the useful part of the action's output. */
export function codeValue(action: ScriptAction, raw: unknown): unknown {
	if (action === 'assert') {
		return true;
	}

	if (!isObject(raw)) {
		return raw;
	}

	const pick: Partial<Record<ScriptAction, (r: Record<string, unknown>) => unknown>> = {
		find: (r) => r.matches ?? [],
		click_text: (r) => r.clicked,
		pixel: (r) => r.hex,
		get_cursor_position: (r) => [r.x, r.y],
		clipboard_get: (r) => r.text,
		app_script: (r) => r.output,
		detect: (r) => r.objects ?? [],
	};
	return pick[action]?.(raw) ?? raw;
}

/** Where a code error happened, from its stack: "line 3". */
const lineOf = (stack: string | undefined): number | undefined => {
	const m = /script\.js:(\d+)(?::\d+)?/.exec(stack ?? '');
	return m ? Number(m[1]) : undefined;
};

/** Wrap the code so `await` and `return` work at its top level; line 1 of the code stays line 1. */
const wrap = (code: string) => `(async () => {\n${code}\n})`;

/** Check the code parses before anything runs. Throws naming the line. */
export function compileCode(code: string): void {
	if (code.length > maxCodeChars) {
		throw new Error(`run_script: code is ${code.length} characters; the limit is ${maxCodeChars}`);
	}

	try {
		// eslint-disable-next-line no-new
		new vm.Script(wrap(code), {filename: 'script.js', lineOffset: -1});
	} catch (error) {
		const e = error as Error;
		const line = Number(/script\.js:(\d+)/.exec(e.stack ?? '')?.[1]);
		const where = !line ? '' : line > code.split('\n').length ? ' (at the end of the code: something is left open)' : ` (line ${line})`;
		throw new Error(`run_script: code: ${e.name}: ${e.message}${where}`);
	}
}

/** Defines the action functions inside the code's context. `__host` and `__log` come from the worker. */
const prelude = `
"use strict";
const __fields = JSON.parse(__fieldsJson);
const __plain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
async function __call(step) {
	const reply = JSON.parse(await __host(JSON.stringify(step)));
	if ('error' in reply) {
		const e = new Error(reply.error);
		e.action = step.action;
		e.call = reply.call;
		throw e;
	}
	return reply.value;
}
for (const [name, fields] of Object.entries(__fields)) {
	globalThis[name] = (...args) => {
		const step = {};
		if (args.length > 0 && __plain(args[args.length - 1])) {
			Object.assign(step, args.pop());
		}
		// wait_for({any: [...]}, {timeout: 5}): no positional field takes a plain object, so any is options too
		for (let i = args.length - 1; i >= 0; i--) {
			if (__plain(args[i])) {
				Object.assign(step, args.splice(i, 1)[0], {...step});
			}
		}
		// left_click(313, 184) means left_click([313, 184])
		if (fields[0] === 'coordinate' && typeof args[0] === 'number' && typeof args[1] === 'number') {
			args.splice(0, 2, [args[0], args[1]]);
		}
		// key("cmd", "n") means key("cmd+n")
		if (name.startsWith('key') && args.length > 1 && args.every((x) => typeof x === 'string')) {
			args.splice(0, args.length, args.join('+'));
		}
		if (args.length > fields.length) {
			return Promise.reject(new TypeError(name + '() takes ' + (fields.length ? fields.join(', ') + ', then ' : '') + 'an options object'));
		}
		fields.forEach((f, i) => {
			if (args[i] !== undefined) step[f] = args[i];
		});
		step.action = name;
		return __call(step);
	};
}
globalThis.act = (step) => __call(step);
globalThis.sleep = (seconds) => globalThis.wait(seconds);
globalThis.log = (...xs) => __log(xs.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
delete globalThis.__fieldsJson;
`;

/** The worker: runs the code in a bare context and relays each action to the main thread. */
const workerSource = `
const {parentPort, workerData} = require('node:worker_threads');
const vm = require('node:vm');
const pending = new Map();
let next = 0;
parentPort.on('message', (m) => {
	const resolve = pending.get(m.id);
	pending.delete(m.id);
	resolve?.(m.reply);
});
const context = vm.createContext({
	__fieldsJson: workerData.fields,
	__host: (json) => new Promise((resolve) => {
		const id = next++;
		pending.set(id, resolve);
		parentPort.postMessage({type: 'call', id, step: json});
	}),
	__log: (text) => parentPort.postMessage({type: 'log', text: String(text)}),
}, {codeGeneration: {strings: false, wasm: false}});
vm.runInContext(workerData.prelude, context);
const describe = (e) => ({
	name: e?.name ?? 'Error', message: e?.message ?? String(e), stack: e?.stack, call: typeof e?.call === 'number' ? e.call : undefined,
});
let fn;
try {
	fn = new vm.Script(workerData.wrapped, {filename: 'script.js', lineOffset: -1}).runInContext(context);
} catch (e) {
	parentPort.postMessage({type: 'done', error: describe(e)});
}
if (fn) {
	Promise.resolve().then(() => fn()).then((value) => {
		let json;
		try {
			json = value === undefined ? undefined : JSON.stringify(value);
		} catch {
			json = JSON.stringify(String(value));
		}
		parentPort.postMessage({type: 'done', value: json});
	}, (e) => parentPort.postMessage({type: 'done', error: describe(e)}));
}
`;

type Outcome =
	| {type: 'done'; value?: string; error?: {name: string; message: string; stack?: string; call?: number}}
	| {type: 'deadline'}
	| {type: 'crashed'; message: string};

export type CodeResult = ScriptResult & {
	/** What the code returned (JSON), if anything. */
	return_value?: unknown;
	logs?: string[];
};

/**
 * Run JavaScript that drives the computer through the action functions. Never throws for a failing
 * action or a code error: the result says what stopped it, with the window's ui_tree, like runScript.
 * `executed` gets each action as it is run, for tracing.
 */
export async function runCode(
	code: string,
	deps: ScriptDeps,
	opts: RunOptions & {
		space: ScreenSpace;
		/** Called with each action once it's checked, before it runs (e.g. to require perception support). */
		onValidated?: (v: ValidatedScript) => void;
		executed?: ScriptStep[];
	},
): Promise<CodeResult> {
	compileCode(code);
	const run = await startRun(deps, {...opts, keepTrees: false}, 0);
	const executed = opts.executed ?? [];
	const logs: string[] = [];
	const failures = new Map<number, RunFailure>();
	let calls = 0;
	let fatal: RunFailure | undefined;
	// Actions share one screen: run them one at a time, even when the code doesn't await each
	let queue: Promise<unknown> = Promise.resolve();

	const handle = async (json: string): Promise<{value?: unknown; error?: string; call?: number}> => {
		const n = calls;
		calls += 1;
		let step: ScriptStep;
		let action = 'act';
		try {
			const parsed = JSON.parse(json) as Record<string, unknown>;
			action = String(parsed.action);
			if (n >= maxCodeCalls) {
				throw new Error(`more than ${maxCodeCalls} actions in one run`);
			}

			if (blockActions.has(action)) {
				throw new Error(`there is no ${action}() in code: use JavaScript's ${action === 'repeat' ? 'for or while' : action === 'try' ? 'try/catch' : 'if'}`);
			}

			if (parsed.save_as !== undefined) {
				throw new Error('save_as is for step lists: keep the value the call returns in a variable');
			}

			const v = validateScript([parsed], opts.space);
			opts.onValidated?.(v);
			step = v.steps[0]!;
		} catch (error) {
			const message = `${action}(): ${(error as Error).message.replace(/^run_script: step 0(\.|\s)?/, '').replace(/^\(\w+\): /, '')}`;
			failures.set(n, {i: n, ...((scriptActions as readonly string[]).includes(action) ? {action: action as ScriptAction} : {}), error: message});
			return {error: message, call: n};
		}

		executed.push(step);
		try {
			const raw = await run.runOne(step, n, String(n));
			await run.pause(opts.paceMs);
			return {value: codeValue(step.action, raw)};
		} catch (error) {
			if (!(error instanceof BlockFailure)) {
				throw error;
			}

			const failure: RunFailure = {
				i: n, at: error.at, action: step.action, error: error.message,
			};
			failures.set(n, failure);
			if (error.script) {
				fatal = failure;
			} else {
				run.records.push({
					i: n, action: step.action, ms: 0, caught: error.message,
				});
			}

			return {error: error.message, call: n};
		}
	};

	const worker = new Worker(workerSource, {
		eval: true,
		workerData: {
			wrapped: wrap(code), prelude, fields: JSON.stringify(Object.fromEntries(scriptActions.filter((a) => !blockActions.has(a)).map((a) => [a, positionalFields[a as keyof typeof positionalFields]]))),
		},
		resourceLimits: {maxOldGenerationSizeMb: 256},
		stdout: true,
		stderr: true,
	});

	const outcome = await new Promise<Outcome>((resolve) => {
		const check = setInterval(() => {
			if (fatal || run.remainingMs() <= 0) {
				resolve({type: 'deadline'});
			}
		}, 100);
		const end = (o: Outcome) => {
			clearInterval(check);
			resolve(o);
		};

		worker.on('message', (m: {type: string; id?: number; step?: string; text?: string; value?: string; error?: unknown}) => {
			if (m.type === 'log' && logs.length < maxLogs) {
				logs.push(m.text!.length > maxLogChars ? `${m.text!.slice(0, maxLogChars)}…` : m.text!);
			} else if (m.type === 'call') {
				const next = queue.then(async () => handle(m.step!));
				queue = next.catch(() => undefined);
				next.then((reply) => {
					if (fatal) {
						end({type: 'deadline'});
						return;
					}

					worker.postMessage({id: m.id, reply: JSON.stringify(reply)});
				}, (error: unknown) => {
					end({type: 'crashed', message: (error as Error).message});
				});
			} else if (m.type === 'done') {
				end(m as Outcome);
			}
		});
		worker.on('error', (error) => {
			end({type: 'crashed', message: error.message});
		});
		worker.on('exit', (exitCode) => {
			end({type: 'crashed', message: `the code's worker exited (${exitCode})`});
		});
	});

	await worker.terminate();
	// An action still running when the time ran out finishes before keys are released
	await queue;

	const extra: Partial<CodeResult> = {trees: [], ...(logs.length ? {logs} : {})};
	let failure: RunFailure | undefined;
	if (outcome.type === 'deadline') {
		failure = fatal ?? {error: `the script reached its ${run.maxMs / 1000} s limit while its code was running`};
	} else if (outcome.type === 'crashed') {
		failure = {error: `the code stopped: ${outcome.message}`};
	} else if (outcome.error) {
		const {name, message, stack, call} = outcome.error;
		const fromAction = call === undefined ? undefined : failures.get(call);
		if (message === fromAction?.error) {
			failure = fromAction;
			// It wasn't caught after all: the failure is reported as the failed step instead
			const noted = run.records.findIndex((r) => r.i === call && r.caught !== undefined);
			if (noted >= 0) {
				run.records.splice(noted, 1);
			}
		} else {
			const line = lineOf(stack);
			failure = {error: `${name}: ${message}${line ? ` (line ${line})` : ''}`};
		}
	} else if (outcome.value !== undefined) {
		extra.return_value = outcome.value.length > maxReturnChars
			? `${outcome.value.slice(0, maxReturnChars)}… (${outcome.value.length - maxReturnChars} more characters cut)`
			: JSON.parse(outcome.value);
	}

	return run.finish(failure, extra) as Promise<CodeResult>;
}
