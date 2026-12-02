#!/usr/bin/env node
// The real computer-use-mcp server (real tool descriptions, instructions, memory tool and store),
// with the computer tool's actions faked so an eval never touches the screen. Every call is
// appended to $EVAL_LOG as one JSON line. $EVAL_CASE names a case in cases.mjs, whose `screen`
// supplies what the fake screen answers.
import {appendFileSync} from 'node:fs';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createServer} from '../../dist/index.js';
import {fillParams, MemoryStore} from '../../dist/utils/memory.js';
import {loadFleet} from '../../dist/utils/fleet.js';
import {cases} from './cases.mjs';

const log = (entry) => appendFileSync(process.env.EVAL_LOG, `${JSON.stringify({t: Date.now(), ...entry})}\n`);
const testCase = cases.find((c) => c.id === process.env.EVAL_CASE);
if (!testCase) {
	throw new Error(`unknown EVAL_CASE ${process.env.EVAL_CASE}`);
}

const screen = testCase.screen ?? {};
const memory = new MemoryStore(process.env.COMPUTER_USE_MCP_MEMORY_DIR, loadFleet());
const text = (s) => ({content: [{type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s)}]});
const fail = (s) => ({...text(s), isError: true});
let calls = 0;

/**
 * What a find/wait_for/click_text sees: the first screen.finds entry whose key the text contains. Unless
 * the case is strict, anything else is found too, so the fake screen agrees with whatever the
 * actions did (a check after a workflow sees its result) and runs stay short.
 */
const lookup = (t = '') => Object.entries(screen.finds ?? {}).find(([k]) => t.toLowerCase().includes(k.toLowerCase()))?.[1]
	?? (screen.strict || !t ? undefined : {source: 'ax', text: t, match: 'exact', role: 'statictext', center: [640, 360], box: [560, 350, 160, 20]});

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

			records.push({i, action: s.action, ms: 40, ...(s.action === 'find' && hit ? {result: {matches: [hit]}} : {})});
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
				return text({...runSteps(w.steps), workflow: w.name});
			}

			if (!Array.isArray(a.script)) {
				return fail('script ([step, ...]) or workflow required for run_script');
			}

			return text(runSteps(a.script));
		}

		case 'ui_tree':
			return text(screen.tree ?? `app ${JSON.stringify(a.app ?? 'Google Chrome')} | window "Untitled" 1440x900 | 3 of 40 elements shown\nwindow "Untitled" @720,450 1440x900\ntextfield "Address and search bar" @520,62 900x28\ntext "Page content" @640,360 160x20`);
		case 'find': {
			const hit = lookup(a.text);
			return text({matches: hit ? [hit] : [], searched: ['ax', 'ocr'], ms: 60});
		}

		case 'click_text':
		case 'wait_for': {
			const hit = lookup(a.text);
			return hit ? text({clicked: hit, method: 'mouse', ms: 50}) : fail(`No element with text "${a.text}" found (searched the Accessibility tree and on-screen text)`);
		}

		case 'get_screenshot':
			return text('(This eval environment has no screenshots. Use ui_tree and find.)');
		default:
			return text({ok: true});
	}
}

const server = createServer();
const tools = server._registeredTools;
const realMemory = tools.memory.handler;
tools.computer.handler = async (args) => {
	const result = fakeComputer(args);
	log({tool: 'computer', args, result: result.content[0].text.slice(0, 400), error: Boolean(result.isError)});
	return result;
};

tools.memory.handler = async (args, extra) => {
	let result;
	try {
		result = await realMemory(args, extra);
	} catch (error) {
		result = fail(error.message);
	}

	log({tool: 'memory', args, result: result.content?.[0]?.text?.slice(0, 400), error: Boolean(result.isError)});
	return result;
};

await server.connect(new StdioServerTransport());
