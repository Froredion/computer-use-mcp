#!/usr/bin/env node
/* eslint-disable camelcase -- result fields match the tool's JSON */
// The real computer-use-mcp server (real tool descriptions, instructions, memory tool, store and
// learner), with the computer tool's actions faked so an eval never touches the screen. Every call
// is appended to $EVAL_LOG as one JSON line. $EVAL_CASE names a case in cases.mjs, whose `screen`
// supplies what the fake screen answers.
import {appendFileSync} from 'node:fs';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createServer} from '../../dist/index.js';
import {fillParams} from '../../dist/utils/memory.js';
import {Learner} from '../../dist/utils/learning.js';
import {validateScript} from '../../dist/utils/script.js';
import {compileSequence, sequenceSchema} from '../../dist/utils/sequence.js';
import {cases} from './cases.mjs';

const log = (entry) => appendFileSync(process.env.EVAL_LOG, `${JSON.stringify({t: Date.now(), ...entry})}\n`);
const testCase = cases.find((c) => c.id === process.env.EVAL_CASE);
if (!testCase) {
	throw new Error(`unknown EVAL_CASE ${process.env.EVAL_CASE}`);
}

const screen = testCase.screen ?? {};
const text = (s) => ({content: [{type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s)}]});
const fail = (s) => ({...text(s), isError: true});
let calls = 0;
let invalid = 0;

let learner;
let memory;
const server = createServer((store) => {
	memory = store;
	learner = new Learner(store);
	return learner;
});

/** The app the fake screen shows. */
const screenApp = () => /^app "([^"]+)"/.exec(screen.tree ?? '')?.[1] ?? 'Google Chrome';

/** Like the real server: the first use of an app this session adds what's saved for it. */
function withApp(result, app) {
	const extra = learner.firstUse(app);
	return extra ? {...result, content: [...result.content, {type: 'text', text: extra}]} : result;
}

/**
 * What a find/wait_for/click_text sees: the first screen.finds entry whose key the text contains. Unless
 * the case is strict, anything else is found too, so the fake screen agrees with whatever the
 * actions did (a check after a workflow sees its result) and runs stay short.
 */
const lookup = (t = '') => Object.entries(screen.finds ?? {}).find(([k]) => t.toLowerCase().includes(k.toLowerCase()))?.[1]
	?? (screen.strict || !t
		? undefined
		: {
			source: 'ax', text: t, match: 'exact', role: 'statictext', center: [640, 360], box: [560, 350, 160, 20],
		});

function runSteps(steps) {
	const records = [];
	for (const [i, s] of steps.entries()) {
		if (['find', 'click_text', 'wait_for', 'assert'].includes(s.action) && s.text && !s.gone && !s.optional) {
			const hit = lookup(s.text);
			if (!hit && screen.strict) {
				return {
					ok: false, failed_step: i, failed_action: s.action, error: `No element with text "${s.text}" found`, steps: records,
					fail_tree: screen.tree ?? '(empty window)',
				};
			}

			const result = hit && s.action === 'find' ? {matches: [hit]} : (hit && s.action === 'click_text' ? {clicked: hit} : undefined);
			records.push({
				i, action: s.action, ms: 40, ...(result ? {result} : {}),
			});
		} else {
			records.push({i, action: s.action, ms: s.action === 'wait' ? Math.round((s.duration ?? 0) * 1000) : 15});
		}
	}

	return {ok: true, elapsed_ms: 900, steps: records};
}

function fakeComputer(a) {
	calls += 1;
	if (calls > 8) {
		return fail('EVAL ENVIRONMENT: the session time is up. Stop calling tools and report what you did.');
	}

	switch (a.action) {
		case 'run_script': {
			if (a.workflow !== undefined) {
				const w = memory.getWorkflow(a.workflow);
				if (!w) {
					return fail(`No saved workflow named "${a.workflow}".`);
				}

				try {
					fillParams(w.steps, a.params ?? {}, w.params);
				} catch (error) {
					return fail(error.message);
				}

				memory.recordRun(w.name, true);
				const replayed = runSteps(w.steps);
				learner.afterScript(w.steps, replayed, {workflow: w.name});
				return withApp(text({...replayed, workflow: w.name}), w.app);
			}

			if (!Array.isArray(a.script)) {
				return fail('script ([step, ...]) or workflow required for run_script');
			}

			// The real check, so the eval catches steps the model gets wrong
			try {
				validateScript(a.script, {scale: 1, width: 1440, height: 900});
			} catch (error) {
				invalid += 1;
				return fail(error.message);
			}

			const ran = runSteps(a.script);
			const kept = learner.afterScript(a.script, ran);
			return withApp(text({...ran, ...kept}), a.script.find((x) => x?.app)?.app ?? learner.currentApp);
		}

		case 'ui_tree': {
			const app = a.app ?? screenApp();
			learner.currentApp = app;
			return withApp(text(screen.tree ?? `app ${JSON.stringify(app)} | window "Untitled" 1440x900 | 3 of 40 elements shown\nwindow "Untitled" @720,450 1440x900\ntextfield "Address and search bar" @520,62 900x28\ntext "Page content" @640,360 160x20`), app);
		}

		case 'find': {
			const hit = lookup(a.text);
			const found = {
				matches: hit ? [hit] : [], searched: ['ax', 'ocr'], app: a.app ?? screenApp(), ms: 60,
			};
			learner.afterFind(found, a.app);
			return withApp(text(found), found.app);
		}

		case 'click_text':
		case 'wait_for': {
			const hit = lookup(a.text);
			if (!hit) {
				return fail(`No element with text "${a.text}" found (searched the Accessibility tree and on-screen text)`);
			}

			const app = a.app ?? screenApp();
			if (a.action === 'click_text') {
				learner.afterFind({clicked: hit, app}, a.app);
			}

			return withApp(text(a.action === 'click_text' ? {clicked: hit, method: 'mouse', ms: 50} : {met: 'found', match: hit, elapsed_ms: 120}), app);
		}

		case 'run_sequence': {
			const parsed = sequenceSchema.safeParse(a.sequence);
			try {
				if (!parsed.success) {
					throw new Error(`sequence: ${parsed.error.issues[0]?.message}`);
				}

				const compiled = compileSequence(parsed.data, {scale: 1, width: 1440, height: 900});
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
		default:
			return text({ok: true});
	}
}

const tools = server._registeredTools;
const realMemory = tools.memory.handler;
tools.computer.handler = async (args) => {
	const result = fakeComputer(args);
	log({
		tool: 'computer', args, invalid, result: result.content.map((c) => c.text).join('\n---\n').slice(0, 2000), error: Boolean(result.isError),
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
