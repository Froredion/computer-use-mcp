#!/usr/bin/env node
/* eslint-disable camelcase -- result fields match the tool's JSON */
// The real computer-use-mcp server (real tool descriptions, instructions, memory tool, store and
// learner) with a fake screen, so an eval never touches the real one. run_script goes through the
// real validator and runner; only the individual actions are faked. Every call is appended to
// $EVAL_LOG as one JSON line. $EVAL_CASE names a case in cases.mjs, whose `screen` says what the
// fake screen shows:
//   tree: ui_tree's text; finds: {key: match} for texts containing key; strict: only those exist
//   visible: texts shown at the start (strict screens); effects: [{when, on?, show?, hide?}], applied
//   when a step (of action `on`, if given) has text containing `when`; scrollReveals: {text, after: N}
import {appendFileSync} from 'node:fs';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createServer} from '../../dist/index.js';
import {fillParams} from '../../dist/utils/memory.js';
import {Learner} from '../../dist/utils/learning.js';
import {runScript, scriptForm, validateScript} from '../../dist/utils/script.js';
import {runCode} from '../../dist/utils/scriptCode.js';
import {fillCode} from '../../dist/utils/codeMemory.js';
import {itemsScreen} from './items.mjs';
import {compileSequence, sequenceSchema} from '../../dist/utils/sequence.js';
import {cases} from './cases.mjs';

const log = (entry) => appendFileSync(process.env.EVAL_LOG, `${JSON.stringify({t: Date.now(), ...entry})}\n`);
const testCase = cases.find((c) => c.id === process.env.EVAL_CASE);
if (!testCase) {
	throw new Error(`unknown EVAL_CASE ${process.env.EVAL_CASE}`);
}

const screen = testCase.screen ?? {};
const space = {scale: 1, width: 1440, height: 900};
const text = (s) => ({content: [{type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s)}]});
const fail = (s) => ({...text(s), isError: true});
let calls = 0;
let invalid = 0;
let scrolls = 0;
const visible = new Set(screen.visible ?? []);
// Cases that compare script forms use a screen of placed items (items.mjs)
const items = screen.items ? itemsScreen(screen) : undefined;

let learner;
let memory;
const server = createServer((store) => {
	memory = store;
	learner = new Learner(store);
	return learner;
});

const screenApp = () => /^app "([^"]+)"/.exec(screen.tree ?? '')?.[1] ?? 'Google Chrome';

function withApp(result, app) {
	const extra = learner.firstUse(app);
	return extra ? {...result, content: [...result.content, {type: 'text', text: extra}]} : result;
}

const matchFor = (t) => ({
	source: 'ax', text: t, match: 'exact', role: 'statictext', center: [640, 360], box: [560, 350, 160, 20],
});

/**
 * What a find/wait_for/click_text sees. screen.finds entries match texts containing their key. On a
 * strict screen only those and the visible texts exist; otherwise anything is found, so the fake
 * screen agrees with whatever the actions did and runs stay short.
 */
function lookup(t = '', strict = screen.strict) {
	const lower = t.toLowerCase();
	const entry = Object.entries(screen.finds ?? {}).find(([k]) => lower.includes(k.toLowerCase()));
	if (entry && (!screen.visible || visible.has(entry[0]))) {
		return entry[1];
	}

	const shown = [...visible].find((v) => v.toLowerCase().includes(lower) || lower.includes(v.toLowerCase()));
	if (shown) {
		return matchFor(shown);
	}

	return strict || !t ? undefined : matchFor(t);
}

/** Apply what an action does to the fake screen. */
function affect(step) {
	if (step.action === 'scroll') {
		scrolls += 1;
		if (screen.scrollReveals && scrolls >= screen.scrollReveals.after) {
			visible.add(screen.scrollReveals.text);
		}
	}

	for (const effect of screen.effects ?? []) {
		// on: 'click' fires for click_text naming it, or a click by coordinate while it's on screen
		const byCoordinate = ['left_click', 'double_click'].includes(step.action) && visible.has(effect.when);
		const named = String(step.text ?? '').includes(effect.when);
		const fires = effect.on === 'click'
			? (step.action === 'click_text' && named) || byCoordinate
			: (!effect.on || effect.on === step.action) && named;
		if (!fires) {
			continue;
		}

		for (const t of effect.show ?? []) {
			visible.add(t);
		}

		for (const t of effect.hide ?? []) {
			visible.delete(t);
		}
	}
}

/** One faked action, as the real computer tool would answer it. Throws like the real one. */
function act(step) {
	if (items) {
		log({tool: 'act', step});
		return items.act(step);
	}

	switch (step.action) {
		case 'find': {
			const hit = lookup(step.text);
			return {
				matches: hit ? [hit] : [], searched: ['ax', 'ocr'], app: step.app ?? screenApp(), ms: 60,
			};
		}

		case 'click_text': {
			const hit = lookup(step.text);
			if (!hit) {
				throw new Error(`No element with text "${step.text}" found (searched the Accessibility tree and on-screen text)`);
			}

			affect(step);
			return {clicked: hit, method: 'mouse', ms: 50};
		}

		case 'wait_for': {
			if (step.any) {
				const matched = step.any.find((t) => lookup(t));
				if (!matched) {
					throw new Error(`wait_for timed out after ${step.timeout ?? 10} s: ${step.any.map((t) => `"${t}"`).join(' or ')} never appeared`);
				}

				return {
					met: 'found', matched, match: lookup(matched), elapsed_ms: 120,
				};
			}

			// Lenient screens find anything expected to appear, but nothing is "still shown" unless it really is
			const hit = lookup(step.text, step.gone ? true : undefined);
			if (Boolean(hit) === Boolean(step.gone) && !step.change) {
				throw new Error(`wait_for timed out after ${step.timeout ?? 10} s: "${step.text}" ${step.gone ? 'is still showing' : 'never appeared'}`);
			}

			return {met: step.gone ? 'gone' : 'found', ...(hit ? {match: hit} : {}), elapsed_ms: 120};
		}

		case 'ui_tree':
			// A fixed tree, plus whatever the actions have made appear since
			return [screen.tree ?? `app "${step.app ?? screenApp()}" | window "Untitled" 1440x900`, ...[...visible].filter((t) => !(screen.tree ?? '').includes(`"${t}"`)).map((t) => `text "${t}" @640,360 160x20`)].join('\n');
		case 'pixel':
			return {hex: '#ffffff'};
		case 'get_cursor_position':
			return {x: 640, y: 360};
		default:
			affect(step);
			return {ok: true};
	}
}

const scriptDeps = {
	async act(step) {
		return act(step);
	},
	async textShown(step) {
		if (items) {
			return items.shown(step);
		}

		return Boolean(lookup(step.text, step.gone ? true : undefined));
	},
	async pixelHex() {
		return '#ffffff';
	},
	async releaseKey() {
		// Nothing is really held
	},
	async releaseLeftButton() {
		// Nothing is really held
	},
	async failureTree() {
		return act({action: 'ui_tree'});
	},
	async sleep() {
		// The fake screen changes only when an action changes it, so waiting is instant
	},
	now: () => Date.now(),
};

async function runSteps(steps) {
	const validated = validateScript(steps, space);
	return runScript(validated, scriptDeps);
}

async function fakeComputer(a) {
	calls += 1;
	if (calls > 10) {
		return fail('EVAL ENVIRONMENT: the session time is up. Stop calling tools and report what you did.');
	}

	switch (a.action) {
		case 'run_script': {
			if (scriptForm() !== 'both' && (scriptForm() === 'steps' ? a.code : a.script) !== undefined) {
				return fail(scriptForm() === 'steps' ? 'run_script takes script (a list of steps) here, not code' : 'run_script takes code (JavaScript) here, not script');
			}

			const saved = a.workflow === undefined ? undefined : memory.getWorkflow(a.workflow);
			let {code} = a;
			if (saved?.code !== undefined) {
				try {
					code = fillCode(saved.code, a.params ?? {}, saved.params);
				} catch (error) {
					return fail(error.message);
				}
			}

			if (code !== undefined) {
				let result;
				const executed = [];
				try {
					result = await runCode(code, scriptDeps, {space, executed});
				} catch (error) {
					invalid += 1;
					return fail(error.message);
				}

				if (saved) {
					memory.recordRun(saved.name, result.ok);
				}

				const kept = learner.afterCode(code, executed, result, {workflow: saved?.name});
				const {fail_tree: failTree, ...summary} = result;
				delete summary.trees;
				const out = text({...summary, ...(saved ? {workflow: saved.name} : {}), ...kept});
				if (failTree) {
					out.content.push({type: 'text', text: `ui_tree when it failed:\n${failTree}`});
				}

				return withApp(out, saved?.app ?? learner.currentApp);
			}

			let steps = a.script;
			if (a.workflow !== undefined) {
				const w = memory.getWorkflow(a.workflow);
				if (!w) {
					return fail(`No saved workflow named "${a.workflow}".`);
				}

				try {
					steps = fillParams(w.steps, a.params ?? {}, w.params);
				} catch (error) {
					return fail(error.message);
				}
			}

			if (!Array.isArray(steps)) {
				return fail('script ([step, ...]) or workflow required for run_script');
			}

			let result;
			try {
				result = await runSteps(steps);
			} catch (error) {
				// The validator's verdict on a script the model wrote: what the eval counts as a bad script
				invalid += 1;
				return fail(error.message);
			}

			if (a.workflow !== undefined) {
				memory.recordRun(a.workflow, result.ok);
			}

			const kept = learner.afterScript(steps, result, {workflow: a.workflow});
			const {fail_tree: failTree, ...summary} = result;
			delete summary.trees;
			const out = text({...summary, ...(a.workflow ? {workflow: a.workflow} : {}), ...kept});
			if (failTree) {
				out.content.push({type: 'text', text: `ui_tree when it failed:\n${failTree}`});
			}

			return withApp(out, steps.find((x) => x?.app)?.app ?? learner.currentApp);
		}

		case 'run_sequence': {
			const parsed = sequenceSchema.safeParse(a.sequence);
			try {
				if (!parsed.success) {
					throw new Error(`sequence: ${parsed.error.issues[0]?.message}`);
				}

				const compiled = compileSequence(parsed.data, space);
				return text({
					ok: true, planned_ms: compiled.durationMs, actual_ms: compiled.durationMs + 1, max_drift_ms: 1,
				});
			} catch (error) {
				invalid += 1;
				return fail(`step 0 (sequence): ${error.message}`);
			}
		}

		case 'get_screenshot':
			return text('(This eval environment has no screenshots. Use ui_tree and find.)');
		default: {
			try {
				const out = act(a);
				const app = a.app ?? screenApp();
				if (a.action === 'ui_tree') {
					learner.currentApp = app;
					return withApp(text(out), app);
				}

				if (a.action === 'find' || a.action === 'click_text') {
					learner.afterFind(out, a.app);
				}

				return withApp(text(out), ['find', 'click_text', 'wait_for'].includes(a.action) ? app : undefined);
			} catch (error) {
				return fail(error.message);
			}
		}
	}
}

const tools = server._registeredTools;
const realMemory = tools.memory.handler;
tools.computer.handler = async (args) => {
	const result = await fakeComputer(args);
	log({
		tool: 'computer', args, invalid, result: result.content.map((c) => c.text).join('\n---\n').slice(0, 2000), error: Boolean(result.isError),
		...(items ? {state: items.state()} : {}),
	});
	return result;
};

tools.memory.handler = async (args, extra) => {
	let result;
	try {
		result = await realMemory(args, extra);
	} catch (error) {
		result = fail(error.message);
	}

	log({
		tool: 'memory', args, result: result.content?.[0]?.text?.slice(0, 400), error: Boolean(result.isError),
	});
	return result;
};

await server.connect(new StdioServerTransport());
