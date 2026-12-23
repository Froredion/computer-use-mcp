#!/usr/bin/env node
/* eslint-disable camelcase */
// Work benchmark: real jobs (tasks.mjs), each run by a fresh headless Claude Code session with only
// this server connected, checked by script, and timed with the time split between Claude (thinking
// and writing calls) and the tools (actions on screen). See bench/work/README.md.
//
//   npm run build && node bench/work/run.mjs [--reps 3] [--only A1] [--model claude-sonnet-5-5]
//       [--conditions plain,cold,warm] [--trace-dir DIR]
//   plain: only the basic computer-use actions (a baseline); cold: every feature, empty memory; warm: what cold left
//   cold-steps, cold-code, cold-both (and warm-…): the same with run_script offered as a step list, as JavaScript, or either
//   (COMPUTER_USE_MCP_SCRIPT_FORM); each form keeps its own memory, so one form's kept scripts never reach another
//
// It drives this computer's screen and quits the task's apps between runs, so it refuses to start
// while one of them is already open.
import {spawn} from 'node:child_process';
import {
	appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveClaude} from '../real/jobs.mjs';
import {macTasks, sh} from './tasks.mjs';

// Only when run, not when the tests import timeSplit (they run on Windows and Linux too).
if (process.argv[1] === fileURLToPath(import.meta.url) && process.platform !== 'darwin') {
	console.error('The work benchmark has macOS tasks so far (Windows tasks come next).');
	process.exit(2);
}

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '3'));
const model = arg('model', 'claude-sonnet-5-5');
const only = arg('only')?.split(',');
const conditions = arg('conditions', 'cold,warm').split(',');
const traceDir = arg('trace-dir');
const timeoutMs = Number(arg('timeout-min', '15')) * 60_000;
const server = resolve(join(here, '../../dist/main.js'));
const outDir = arg('out', mkdtempSync(join(tmpdir(), 'cu-work-bench-')));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');
const workDir = join(homedir(), 'cu-bench-work');
const claude = resolveClaude();
const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

/** The script form a condition names ("cold-code" → "code"), if any. */
const formOf = (condition) => /-(steps|code|both)$/.exec(condition)?.[1];

const running = (app) => Boolean(sh('pgrep', ['-x', app.process]));
const quit = (app) => sh('pkill', ['-x', app.process]);

/**
 * Where the time went, from stream-json events stamped on arrival: a tool's time runs from the
 * assistant message carrying its tool_use to the user message carrying its result; the rest is
 * Claude (and the CLI) between them.
 */
export function timeSplit(stamped, wallMs) {
	// Calls made together run together: count the time while any call is pending, once
	const pending = new Set();
	let toolMs = 0;
	let since;
	let first;
	for (const {at, event} of stamped) {
		for (const c of event.message?.content ?? []) {
			if (event.type === 'assistant' && c.type === 'tool_use') {
				first ??= at;
				if (pending.size === 0) {
					since = at;
				}

				pending.add(c.id);
			} else if (event.type === 'user' && c.type === 'tool_result' && pending.delete(c.tool_use_id) && pending.size === 0) {
				toolMs += at - since;
			}
		}
	}

	return {tool_s: Math.round(toolMs / 100) / 10, claude_s: Math.round((wallMs - toolMs) / 100) / 10, first_call_s: first === undefined ? undefined : Math.round(first / 100) / 10};
}

async function runOne(task, condition, rep, memoryDir) {
	for (const app of task.apps) {
		quit(app);
	}

	await sleep(1500);
	await task.setup();
	await sleep(4000);
	// Run folders (events, screenshots in results) go under --out, not the system temp folder on a small disk
	const runDir = mkdtempSync(join(outDir, `${task.id}-${condition}-`));
	const work = join(runDir, 'work');
	mkdirSync(work);
	const env = {
		COMPUTER_USE_MCP_MEMORY_DIR: memoryDir,
		// GUI only: no AppleScript/PowerShell shortcuts into the apps
		COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS: '0',
		...(traceDir ? {COMPUTER_USE_MCP_TRACE_DIR: traceDir} : {}),
		// plain: the baseline, basic actions only (screenshot, mouse, keyboard), each returning a screenshot
		...(condition === 'plain' ? {COMPUTER_USE_MCP_PLAIN: '1'} : {}),
		...(formOf(condition) ? {COMPUTER_USE_MCP_SCRIPT_FORM: formOf(condition)} : {}),
	};
	const mcpConfig = join(runDir, 'mcp.json');
	writeFileSync(mcpConfig, JSON.stringify({mcpServers: {cu: {command: process.execPath, args: [server], env}}}));
	const t0 = Date.now();
	const child = spawn(claude.command, [
		...claude.prefix,
		'-p',
		task.prompt,
		'--model',
		model,
		'--mcp-config',
		mcpConfig,
		'--strict-mcp-config',
		'--tools',
		'',
		'--allowedTools',
		'mcp__cu__computer',
		...(condition === 'plain' ? [] : ['mcp__cu__memory']),
		'--setting-sources',
		'project',
		'--no-session-persistence',
		'--output-format',
		'stream-json',
		'--verbose',
		'--max-budget-usd',
		'5',
	], {cwd: work, stdio: ['ignore', 'pipe', 'pipe']});
	const stamped = [];
	let buffer = '';
	child.stdout.on('data', (d) => {
		const at = Date.now() - t0;
		buffer += d;
		const lines = buffer.split('\n');
		buffer = lines.pop();
		for (const line of lines.filter(Boolean)) {
			try {
				stamped.push({at, event: JSON.parse(line)});
			} catch {}
		}
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill('SIGTERM');
	}, timeoutMs);
	await new Promise((r) => {
		child.on('close', r);
	});
	clearTimeout(timer);
	const wallMs = Date.now() - t0;
	const events = stamped.map((s) => s.event);
	const final = events.findLast((e) => e.type === 'result');
	const toolUses = events.filter((e) => e.type === 'assistant').flatMap((e) => e.message?.content ?? []).filter((c) => c.type === 'tool_use');
	await sleep(1000);
	let checked;
	try {
		checked = task.check();
	} catch (error) {
		checked = {
			score: 0, max: 1, pass: false, problems: [`check failed: ${error.message}`],
		};
	}

	const record = {
		task: task.id,
		condition,
		...(formOf(condition) ? {form: formOf(condition)} : {}),
		rep,
		model,
		pass: checked.pass,
		score: `${checked.score}/${checked.max}`,
		problems: checked.problems.slice(0, 8),
		wall_s: Math.round(wallMs / 100) / 10,
		...timeSplit(stamped, wallMs),
		tool_calls: toolUses.length,
		screenshots: toolUses.filter((u) => u.input?.action === 'get_screenshot').length,
		scripts: toolUses.filter((u) => u.input?.action === 'run_script').length,
		code_scripts: toolUses.filter((u) => u.input?.action === 'run_script' && u.input?.code !== undefined).length,
		actions: toolUses.map((u) => u.input?.action ?? u.name).join(','),
		turns: final?.num_turns,
		cost_usd: final?.total_cost_usd,
		timed_out: timedOut || undefined,
		answer: typeof final?.result === 'string' ? final.result.slice(0, 200) : undefined,
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), stamped.map((s) => JSON.stringify(s)).join('\n'));
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${task.id} ${condition} #${rep}: ${record.score}, ${record.wall_s} s (Claude ${record.claude_s} s, tools ${record.tool_s} s), ${record.tool_calls} calls, $${(record.cost_usd ?? 0).toFixed(2)}${record.problems.length > 0 ? ` | ${record.problems.slice(0, 3).join('; ')}` : ''}`);
	for (const app of task.apps) {
		quit(app);
	}

	await task.teardown?.();
	return record;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (!existsSync(server)) {
		console.error(`No build at ${server}. Run npm run build first.`);
		process.exit(2);
	}

	if (!claude) {
		console.error('Needs the Claude Code CLI (`claude`), signed in.');
		process.exit(2);
	}

	const tasks = macTasks({workDir}).filter((t) => !only || only.some((o) => t.id.startsWith(o)));
	const busy = [...new Set(tasks.flatMap((t) => t.apps).filter((a) => running(a)).map((a) => a.name))];
	if (busy.length > 0) {
		console.error(`Not starting: ${busy.join(', ')} already running. The bench quits its apps between runs, so save and quit them first.`);
		process.exit(2);
	}

	console.error(`results: ${resultsPath}`);
	const records = [];
	for (const task of tasks) {
		for (let rep = 1; rep <= reps; rep++) {
			// A fresh memory for the cold run; the warm run reuses what the cold run (of the same form) left
			const memories = new Map();
			for (const condition of conditions) {
				const form = formOf(condition) ?? '';
				if (!memories.has(form)) {
					memories.set(form, mkdtempSync(join(tmpdir(), 'cu-work-memory-')));
				}

				// eslint-disable-next-line no-await-in-loop
				records.push(await runOne(task, condition, rep, memories.get(form)));
			}
		}
	}

	const avg = (rs, f) => rs.reduce((s, r) => s + (f(r) ?? 0), 0) / rs.length;
	for (const task of [...new Set(records.map((r) => r.task))]) {
		console.log(`\n${task}`);
		for (const c of conditions) {
			const rs = records.filter((r) => r.task === task && r.condition === c);
			console.log(`  ${c.padEnd(10)} ${rs.filter((r) => r.pass).length}/${rs.length} pass  ${avg(rs, (r) => r.wall_s).toFixed(0)} s (Claude ${avg(rs, (r) => r.claude_s).toFixed(0)} s, tools ${avg(rs, (r) => r.tool_s).toFixed(0)} s)  ${avg(rs, (r) => r.tool_calls).toFixed(1)} calls  $${avg(rs, (r) => r.cost_usd).toFixed(2)}`);
		}
	}
}
