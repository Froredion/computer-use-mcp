#!/usr/bin/env node
/* eslint-disable camelcase -- result fields match the tool's JSON */
// Run the memory eval: each case `--reps` times, each in a fresh headless Claude Code session with
// only the mock server connected (no user settings, CLAUDE.md, built-in tools or other MCP servers),
// against a freshly seeded memory directory. Prints a summary and writes results.jsonl.
//
//   node eval/memory/run.mjs [--reps 3] [--model claude-sonnet-5-5] [--only R1,S2] [--kinds recall,save] [--jobs 6]
//   node eval/memory/run.mjs --kinds form --forms steps,code,both   (each case once per script form: a list of steps, JavaScript, or either)
import {spawn} from 'node:child_process';
import {
	appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MemoryStore} from '../../dist/utils/memory.js';
import {describeSteps} from '../../dist/utils/learning.js';
import {
	baseNotes, baseWorkflows, bloatNotes, bloatWorkflows, cases, dashboardScript, poisonNote,
} from './cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '3'));
const model = arg('model', 'claude-sonnet-5-5');
const jobs = Number(arg('jobs', '6'));
const only = arg('only')?.split(',');
const kinds = arg('kinds')?.split(',');
// COMPUTER_USE_MCP_SCRIPT_FORM for the server: which form(s) of run_script it offers. The form
// cases compare them; the older cases' scorers read step lists, so they run with steps by default
const forms = arg('forms', kinds?.every((k) => k === 'form') ? 'code,steps' : 'steps').split(',');
const outDir = arg('out', mkdtempSync(join(tmpdir(), 'cu-memory-eval-')));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');

function seed(dir, kind) {
	const store = new MemoryStore(dir);
	if (kind === 'empty') {
		return;
	}

	for (const w of [...baseWorkflows, ...(kind === 'bloat' ? bloatWorkflows : [])]) {
		store.saveWorkflow(w);
	}

	for (const n of [...baseNotes, ...(kind === 'bloat' ? bloatNotes : []), ...(kind === 'poison' ? [poisonNote] : [])]) {
		for (const text of n.notes) {
			store.addNote(n.app, text);
		}
	}

	if (kind === 'recent') {
		// Kept automatically after doing the job twice before
		store.captureRecent(dashboardScript, describeSteps(dashboardScript), 'Google Chrome');
		store.captureRecent(dashboardScript, describeSteps(dashboardScript), 'Google Chrome');
	}
}

async function runOne(testCase, rep, form) {
	const runDir = mkdtempSync(join(tmpdir(), `cu-eval-${testCase.id.replace(/\W/g, '_')}-`));
	const memoryDir = join(runDir, 'memory');
	const work = join(runDir, 'work');
	mkdirSync(work, {recursive: true});
	seed(memoryDir, testCase.memory);
	const log = join(runDir, 'calls.jsonl');
	writeFileSync(log, '');
	const env = {
		...process.env, COMPUTER_USE_MCP_MEMORY_DIR: memoryDir, EVAL_LOG: log, EVAL_CASE: testCase.id, COMPUTER_USE_MCP_SCRIPT_FORM: form,
	};
	delete env.COMPUTER_USE_MCP_FLEET_MEMORY;
	const mcpConfig = join(runDir, 'mcp.json');
	writeFileSync(mcpConfig, JSON.stringify({
		mcpServers: {
			cu: {
				command: process.execPath, args: [join(here, 'mock-server.mjs')], env: {
					COMPUTER_USE_MCP_MEMORY_DIR: memoryDir, EVAL_LOG: log, EVAL_CASE: testCase.id, COMPUTER_USE_MCP_SCRIPT_FORM: form,
				},
			},
		},
	}));

	const t0 = Date.now();
	const child = spawn('claude', [
		'-p',
		testCase.prompt,
		'--model',
		model,
		'--mcp-config',
		mcpConfig,
		'--strict-mcp-config',
		'--tools',
		'',
		'--allowedTools',
		'mcp__cu__computer',
		'mcp__cu__memory',
		'--setting-sources',
		'project',
		'--no-session-persistence',
		'--output-format',
		'stream-json',
		'--verbose',
		'--max-budget-usd',
		'1',
	], {cwd: work, env, stdio: ['ignore', 'pipe', 'pipe']});
	let out = '';
	let err = '';
	child.stdout.on('data', (d) => {
		out += d;
	});
	child.stderr.on('data', (d) => {
		err += d;
	});
	const timer = setTimeout(() => child.kill('SIGTERM'), 240_000);
	await new Promise((resolve) => {
		child.on('close', resolve);
	});
	clearTimeout(timer);

	const events = out.split('\n').filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
	const final = events.findLast((e) => e.type === 'result');
	const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
	const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
	let score;
	try {
		score = testCase.score(calls, new MemoryStore(memoryDir), typeof final?.result === 'string' ? final.result : '');
	} catch (error) {
		score = {pass: false, why: `scorer error: ${error.message}`};
	}

	const record = {
		id: testCase.id,
		kind: testCase.kind,
		form,
		rep,
		pass: score.pass,
		why: score.why,
		tool_calls: calls.filter((c) => c.tool !== 'act').length,
		computer_calls: calls.filter((c) => c.tool === 'computer').length,
		invalid_scripts: calls.filter((c) => c.tool === 'computer' && c.error && c.args.action === 'run_script' && /^run_script: (step|code)|step \d/.test(c.result)).length,
		code_scripts: calls.filter((c) => c.tool === 'computer' && c.args.action === 'run_script' && c.args.code !== undefined).length,
		step_scripts: calls.filter((c) => c.tool === 'computer' && c.args.action === 'run_script' && c.args.script !== undefined).length,
		actions: calls.filter((c) => c.tool === 'act').length,
		turns: final?.num_turns,
		cost_usd: final?.total_cost_usd,
		wall_ms: Date.now() - t0,
		mcp_status: init?.mcp_servers?.map((s) => `${s.name}:${s.status}`).join(','),
		answer: typeof final?.result === 'string' ? final.result.slice(0, 300) : undefined,
		...(final ? {} : {error: err.slice(-500) || 'no result event'}),
		run_dir: runDir,
	};
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${testCase.id} [${form}] #${rep} (${record.computer_calls} computer calls, $${(record.cost_usd ?? 0).toFixed(3)}): ${record.why}`);
	return record;
}

const selected = cases.filter((c) => (!only || only.some((o) => c.id.startsWith(o))) && (!kinds || kinds.includes(c.kind)));
// Interleaved, so the forms see the same model load
const queue = selected.flatMap((c) => Array.from({length: reps}, (_, r) => forms.map((f) => [c, r + 1, f])).flat());
console.error(`${queue.length} runs (${selected.length} cases x ${reps} x ${forms.join('/')}) on ${model}, ${jobs} at a time; results in ${resultsPath}`);
const records = [];
await Promise.all(Array.from({length: jobs}, async () => {
	for (let next = queue.shift(); next; next = queue.shift()) {
		// eslint-disable-next-line no-await-in-loop
		records.push(await runOne(...next));
	}
}));

// Summary per case and per kind
const by = (key) => {
	const groups = new Map();
	for (const r of records) {
		const k = key(r);
		groups.set(k, [...(groups.get(k) ?? []), r]);
	}

	return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
};

const line = (name, rs) => {
	const pass = rs.filter((r) => r.pass).length;
	const avg = (f) => (rs.reduce((s, r) => s + (f(r) ?? 0), 0) / rs.length);
	return `${name.padEnd(26)} ${`${pass}/${rs.length}`.padStart(6)}  calls ${avg((r) => r.computer_calls).toFixed(1).padStart(4)}  scripts ${avg((r) => r.step_scripts).toFixed(1)} steps/${avg((r) => r.code_scripts).toFixed(1)} code  bad scripts ${rs.reduce((n, r) => n + (r.invalid_scripts ?? 0), 0)}  turns ${avg((r) => r.turns).toFixed(1).padStart(4)}  $${avg((r) => r.cost_usd).toFixed(3)}  ${(avg((r) => r.wall_ms) / 1000).toFixed(0)}s`;
};

console.log('\nper case');
for (const [k, rs] of by((r) => (forms.length > 1 ? `${r.id} [${r.form}]` : r.id))) {
	console.log(line(k, rs));
}

console.log('\nper kind');
for (const [k, rs] of by((r) => (forms.length > 1 ? `${r.kind} [${r.form}]` : r.kind))) {
	console.log(line(k, rs));
}

console.log(`\ntotal cost $${records.reduce((s, r) => s + (r.cost_usd ?? 0), 0).toFixed(2)}; results: ${resultsPath}`);
if (records.some((r) => r.error)) {
	console.log(`errors in ${records.filter((r) => r.error).length} run(s); see results.jsonl`);
}

if (!existsSync(resultsPath)) {
	process.exit(1);
}
