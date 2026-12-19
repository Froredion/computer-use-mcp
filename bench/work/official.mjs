#!/usr/bin/env node
/* eslint-disable camelcase */
// The official baseline: Anthropic's computer use tool (computer_toolset_20260801) driven by a plain
// Messages API loop, as the docs describe it, on the same tasks and checks as run.mjs. The actions are
// carried out through this server's basic actions only (no ui_tree, scripts, memory or subgoals), so
// what differs from run.mjs is the harness and the tool Claude is trained on, not the screen code.
//
//   npm run build
//   SDK=/path/with/node_modules/@anthropic-ai/sdk  ANTHROPIC_API_KEY=… (or `ant auth login`)
//   node bench/work/official.mjs --sdk-dir DIR [--reps 3] [--only A2] [--model claude-sonnet-5-5]
//       [--effort high] [--out DIR] [--timeout-min 20]
//
// Loop rules from the computer use tool docs: run a turn's tool_use blocks in order; stop at the first
// failure and answer the rest "Not executed: an earlier computer action in this turn failed."; echo
// toolset_name on every result; only screenshot and zoom return images, and when a batch doesn't end
// with one, the last result gets a screenshot attached (saves a round trip). Thinking blocks are passed
// back unchanged and old screenshots are never pruned (preserved thinking).
import {
	appendFileSync, mkdirSync, mkdtempSync, writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import sharp from 'sharp';
import {macTasks, sh} from './tasks.mjs';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? argv[i + 1] : fallback;
};

const here = fileURLToPath(new URL('.', import.meta.url));
const server = resolve(here, '../../dist/main.js');
const workDir = join(homedir(), 'cu-bench-work');
const model = arg('model', 'claude-sonnet-5-5');
const effort = arg('effort', 'high');
const reps = Number(arg('reps', '1'));
const only = arg('only')?.split(',');
const timeoutMs = Number(arg('timeout-min', '20')) * 60_000;
const outDir = resolve(arg('out', join(here, 'results')));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');

// Sonnet 5.5 list prices per million tokens; cache writes (5 min) at 1.25x input
const price = {
	input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5,
};

const notRun = 'Not executed: an earlier computer action in this turn failed.';

/** One MCP connection to this server; the computer tool's basic actions do the work. */
export async function connect() {
	const client = new Client({name: 'official-baseline', version: '1'});
	await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env: {...process.env, COMPUTER_USE_MCP_TRACE_DIR: ''}}));
	const call = async (args) => {
		const r = await client.callTool({name: 'computer', arguments: args});
		if (r.isError) {
			throw new Error(r.content?.[0]?.text ?? 'failed');
		}

		return r.content;
	};

	return {client, call};
}

async function screenshotBlock(call) {
	const content = await call({action: 'get_screenshot'});
	const image = content.find((c) => c.type === 'image');
	return {
		type: 'image', source: {type: 'base64', media_type: image.mimeType, data: image.data},
	};
}

/** zoom: a crop of the full screenshot, enlarged for reading; coordinates stay in the full screenshot's space. */
async function zoomBlock(call, [x0, y0, x1, y1]) {
	const shot = await screenshotBlock(call);
	const left = Math.max(0, Math.round(Math.min(x0, x1)));
	const top = Math.max(0, Math.round(Math.min(y0, y1)));
	const width = Math.max(1, Math.round(Math.abs(x1 - x0)));
	const height = Math.max(1, Math.round(Math.abs(y1 - y0)));
	const crop = await sharp(Buffer.from(shot.source.data, 'base64'))
		.extract({
			left, top, width, height,
		})
		.resize({width: Math.min(1456, width * 4), withoutEnlargement: false})
		.png()
		.toBuffer();
	return {type: 'image', source: {type: 'base64', media_type: 'image/png', data: crop.toString('base64')}};
}

/** Carry out one toolset member through the server's basic actions. Returns tool_result content. */
export async function execute(call, name, input) {
	const at = input.coordinate ? {coordinate: input.coordinate} : {};
	const mods = input.text ? {text: input.text} : {};
	switch (name) {
		case 'screenshot':
			return [await screenshotBlock(call)];
		case 'zoom':
			return [await zoomBlock(call, input.region)];
		case 'left_click':
		case 'right_click':
		case 'middle_click':
		case 'double_click':
		case 'triple_click':
			await call({action: name, ...at, ...mods});
			break;
		case 'left_click_drag':
			await call({action: 'left_click_drag', start_coordinate: input.start_coordinate, coordinate: input.coordinate});
			break;
		case 'mouse_move':
		case 'left_mouse_down':
		case 'left_mouse_up':
			await call({action: name, ...at});
			break;
		case 'cursor_position': {
			const [c] = await call({action: 'get_cursor_position'});
			const {x, y} = JSON.parse(c.text);
			return [{type: 'text', text: `X=${x}, Y=${y}`}];
		}

		case 'scroll':
			// scroll_amount is in wheel clicks; the server scrolls by pixels
			await call({action: 'scroll', ...at, text: `${input.scroll_direction}:${Math.max(1, input.scroll_amount ?? 3) * 100}`});
			break;
		case 'type':
			await call({action: 'type', text: input.text});
			break;
		case 'key':
			for (let i = 0; i < (input.repeat ?? 1); i++) {
				// eslint-disable-next-line no-await-in-loop
				await call({action: 'key', text: input.text});
			}

			break;
		case 'hold_key':
			await call({action: 'hold_key', text: input.text, duration: Math.min(10, input.duration)});
			break;
		case 'wait':
			await sleep(Math.min(300, input.duration ?? 1) * 1000);
			break;
		default:
			throw new Error(`unknown computer action ${name}`);
	}

	return [{type: 'text', text: 'OK'}];
}

async function runOne(Anthropic, task, rep) {
	for (const app of task.apps) {
		sh('pkill', ['-x', app.process]);
	}

	await sleep(1500);
	await task.setup();
	await sleep(4000);
	const runDir = mkdtempSync(join(outDir, `${task.id}-official-`));
	const anthropic = new Anthropic();
	const {client, call} = await connect();
	const messages = [{role: 'user', content: task.prompt}];
	const log = [];
	const usage = {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
	};
	const t0 = Date.now();
	let modelMs = 0;
	let toolMs = 0;
	let calls = 0;
	let screenshots = 0;
	let turns = 0;
	let stop;
	let answer;
	const actions = [];
	try {
		for (;;) {
			if (Date.now() - t0 > timeoutMs) {
				stop = 'timeout';
				break;
			}

			const m0 = Date.now();
			// eslint-disable-next-line no-await-in-loop
			const response = await anthropic.beta.messages.stream({
				model,
				max_tokens: 32_000,
				betas: ['server-side-fallback-2026-07-01'],
				fallbacks: 'default',
				output_config: {effort},
				cache_control: {type: 'ephemeral'},
				tools: [{type: 'computer_toolset_20260801'}],
				messages,
			}).finalMessage();
			modelMs += Date.now() - m0;
			turns += 1;
			const u = response.usage;
			usage.input += u.input_tokens ?? 0;
			usage.output += u.output_tokens ?? 0;
			usage.cacheRead += u.cache_read_input_tokens ?? 0;
			usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
			messages.push({role: 'assistant', content: response.content});
			log.push({at: Date.now() - t0, stop_reason: response.stop_reason, content: response.content.map((b) => (b.type === 'tool_use' ? {tool: b.name, input: b.input} : b.type === 'text' ? {text: b.text} : {type: b.type}))});
			const uses = response.content.filter((b) => b.type === 'tool_use');
			if (response.stop_reason !== 'tool_use' || uses.length === 0) {
				stop = response.stop_reason;
				answer = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
				break;
			}

			const results = [];
			let failed = false;
			const a0 = Date.now();
			for (const use of uses) {
				calls += 1;
				actions.push(use.name);
				if (failed) {
					results.push({
						type: 'tool_result', tool_use_id: use.id, toolset_name: use.toolset_name, is_error: true, content: [{type: 'text', text: notRun}],
					});
					continue;
				}

				try {
					// eslint-disable-next-line no-await-in-loop
					const content = await execute(call, use.name, use.input ?? {});
					screenshots += content.filter((c) => c.type === 'image').length;
					results.push({
						type: 'tool_result', tool_use_id: use.id, toolset_name: use.toolset_name, content,
					});
				} catch (error) {
					failed = true;
					results.push({
						type: 'tool_result', tool_use_id: use.id, toolset_name: use.toolset_name, is_error: true, content: [{type: 'text', text: error.message.slice(0, 500)}],
					});
				}
			}

			// A batch that didn't end by looking gets a screenshot on its last result
			const last = results.at(-1);
			if (!failed && !['screenshot', 'zoom'].includes(uses.at(-1).name)) {
				// eslint-disable-next-line no-await-in-loop
				last.content.push(await screenshotBlock(call));
				screenshots += 1;
			}

			toolMs += Date.now() - a0;
			messages.push({role: 'user', content: results});
		}
	} catch (error) {
		stop = `error: ${error.message.slice(0, 300)}`;
	} finally {
		await client.close();
	}

	const wallMs = Date.now() - t0;
	await sleep(1000);
	let checked;
	try {
		checked = task.check();
	} catch (error) {
		checked = {
			score: 0, max: 1, pass: false, problems: [`check failed: ${error.message}`],
		};
	}

	const cost = ((usage.input * price.input) + (usage.output * price.output) + (usage.cacheRead * price.cacheRead) + (usage.cacheWrite * price.cacheWrite)) / 1e6;
	const record = {
		task: task.id,
		condition: 'official',
		rep,
		model,
		effort,
		pass: checked.pass,
		score: `${checked.score}/${checked.max}`,
		problems: checked.problems.slice(0, 8),
		wall_s: Math.round(wallMs / 100) / 10,
		claude_s: Math.round(modelMs / 100) / 10,
		tool_s: Math.round(toolMs / 100) / 10,
		tool_calls: calls,
		screenshots,
		turns,
		actions: actions.join(','),
		usage,
		cost_usd: Math.round(cost * 1000) / 1000,
		stop,
		answer: answer?.slice(0, 200),
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'log.jsonl'), log.map((l) => JSON.stringify(l)).join('\n'));
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${task.id} official #${rep}: ${record.score}, ${record.wall_s} s (Claude ${record.claude_s} s, tools ${record.tool_s} s), ${calls} calls in ${turns} turns, $${record.cost_usd}${record.problems.length > 0 ? ` | ${record.problems.slice(0, 3).join('; ')}` : ''}${stop === 'end_turn' ? '' : ` | stop: ${stop}`}`);
	for (const app of task.apps) {
		sh('pkill', ['-x', app.process]);
	}

	await task.teardown?.();
	return record;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const sdkDir = arg('sdk-dir');
	if (!sdkDir) {
		console.error('--sdk-dir DIR: a folder whose node_modules has @anthropic-ai/sdk (kept out of this repo\'s dependencies)');
		process.exit(2);
	}

	const sdk = createRequire(join(resolve(sdkDir), 'package.json'))('@anthropic-ai/sdk');
	const Anthropic = sdk.default ?? sdk;
	const tasks = macTasks({workDir}).filter((t) => !only || only.some((o) => t.id.startsWith(o)));
	console.error(`results: ${resultsPath}`);
	const records = [];
	for (const task of tasks) {
		for (let rep = 1; rep <= reps; rep++) {
			// eslint-disable-next-line no-await-in-loop
			records.push(await runOne(Anthropic, task, rep));
		}
	}

	const avg = (rs, f) => rs.reduce((s, r) => s + (f(r) ?? 0), 0) / rs.length;
	for (const task of [...new Set(records.map((r) => r.task))]) {
		const rs = records.filter((r) => r.task === task);
		console.log(`${task}\n  official ${rs.filter((r) => r.pass).length}/${rs.length} pass  ${avg(rs, (r) => r.wall_s).toFixed(0)} s (Claude ${avg(rs, (r) => r.claude_s).toFixed(0)} s, tools ${avg(rs, (r) => r.tool_s).toFixed(0)} s)  ${avg(rs, (r) => r.tool_calls).toFixed(1)} calls  $${avg(rs, (r) => r.cost_usd).toFixed(2)}`);
	}
}
