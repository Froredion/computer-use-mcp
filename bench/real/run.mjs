#!/usr/bin/env node
/* eslint-disable camelcase */
// Real-screen benchmark (macOS and Windows): the same GUI jobs done by Claude through the original
// screenshot-driven server and through this one, timed end to end. Each run is a fresh headless
// Claude Code session (`claude -p`) with only that server connected; the job's result is checked by
// script (the answer, or the saved file) and the apps it used are closed afterwards. The jobs for
// each OS are in jobs.mjs: Calculator, a note saved through the Save dialog (TextEdit / Notepad),
// following a link (Safari / Edge) and reading the OS version from the system settings.
//
//   npm run build && npm run bench:setup     (builds this server, and the baseline into .bench-baseline/)
//   npm run bench:real -- [--reps 2] [--only T1,T3] [--conditions upstream,ours-cold,ours-warm] [--model claude-sonnet-5-5] [--upstream path/to/main.js]
//   npm run bench:real -- --edge-profile     (Windows: open the bench's Edge profile once, to dismiss its first-run screens)
//
// It drives this computer's real screen: run it only when nothing private is on screen.
import {spawn} from 'node:child_process';
import {
	appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	edgeProfileDir, macJobs, openEdgeProfile, resolveClaude, sh, windowsJobs,
} from './jobs.mjs';

if (process.platform !== 'darwin' && process.platform !== 'win32') {
	console.error('The real-screen benchmark drives macOS or Windows apps (Calculator, a text editor, a browser, the system settings); run it on a Mac or a Windows PC.');
	process.exit(2);
}

if (process.argv.includes('--edge-profile')) {
	if (process.platform !== 'win32') {
		console.error('--edge-profile is for Windows, where the Edge job runs in its own profile.');
		process.exit(2);
	}

	openEdgeProfile('https://example.com');
	console.log(`Opened Edge with the bench's profile (${edgeProfileDir()}). Dismiss any welcome, sign-in or sync screens, then close it.`);
	process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '2'));
const model = arg('model', 'claude-sonnet-5-5');
const only = arg('only')?.split(',');
const conditions = arg('conditions', 'upstream,ours-cold,ours-warm').split(',');
const servers = {
	upstream: resolve(arg('upstream', join(here, '../../.bench-baseline/dist/main.js'))),
	ours: resolve(join(here, '../../dist/main.js')),
};
const outDir = arg('out', mkdtempSync(join(tmpdir(), 'cu-real-bench-')));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');
const benchDir = join(homedir(), 'cu-bench');

const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

const platform = process.platform === 'win32' ? windowsJobs({benchDir}) : macJobs({benchDir});
const {tasks} = platform;
const claude = resolveClaude();
// Windows apps (Edge with a fresh profile, Settings) take longer to show their first window
const openDelay = process.platform === 'win32' ? 4000 : 2500;

/** A clean start: the app freshly opened and in front, the bench folder empty. */
async function setup(task) {
	task.quit();
	rmSync(benchDir, {recursive: true, force: true});
	mkdirSync(benchDir, {recursive: true});
	await sleep(1000);
	task.open();
	await sleep(openDelay);
}

/** Stops the run's `claude` and, on Windows, whatever it started (signals don't reach a process tree there). */
function stop(child) {
	if (process.platform === 'win32') {
		sh('taskkill', ['/PID', String(child.pid), '/T', '/F']);
	} else {
		child.kill('SIGTERM');
	}
}

async function runOne(task, condition, rep, memoryDir) {
	await setup(task);
	const runDir = mkdtempSync(join(tmpdir(), `cu-real-${task.id}-${condition}-`));
	const work = join(runDir, 'work');
	mkdirSync(work);
	const server = condition === 'upstream' ? servers.upstream : servers.ours;
	const env = condition === 'upstream' ? {} : {COMPUTER_USE_MCP_MEMORY_DIR: memoryDir};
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
		'mcp__cu__memory',
		'--setting-sources',
		'project',
		'--no-session-persistence',
		'--output-format',
		'stream-json',
		'--verbose',
		'--max-budget-usd',
		'2',
	], {cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
	let out = '';
	child.stdout.on('data', (d) => {
		out += d;
	});
	const timer = setTimeout(() => stop(child), 420_000);
	await new Promise((r) => {
		child.on('close', r);
	});
	clearTimeout(timer);
	const wallMs = Date.now() - t0;

	const events = out.split('\n').filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
	const final = events.findLast((e) => e.type === 'result');
	const toolUses = events.filter((e) => e.type === 'assistant').flatMap((e) => e.message?.content ?? []).filter((c) => c.type === 'tool_use');
	const answer = typeof final?.result === 'string' ? final.result : '';
	let pass = false;
	try {
		pass = Boolean(task.check(answer));
	} catch {
		pass = false;
	}

	const record = {
		task: task.id,
		os: platform.os,
		condition,
		rep,
		pass,
		wall_s: Math.round(wallMs / 100) / 10,
		tool_calls: toolUses.length,
		screenshots: toolUses.filter((u) => u.input?.action === 'get_screenshot').length,
		actions: toolUses.map((u) => u.input?.action ?? u.name).join(','),
		turns: final?.num_turns,
		cost_usd: final?.total_cost_usd,
		answer: answer.slice(0, 200),
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), out);
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${pass ? 'PASS' : 'FAIL'} ${task.id} ${condition} #${rep}: ${record.wall_s} s, ${record.tool_calls} calls (${record.screenshots} screenshots), $${(record.cost_usd ?? 0).toFixed(3)}`);
	task.quit();
	return record;
}

for (const [name, path] of Object.entries(servers)) {
	if (conditions.some((c) => c.startsWith(name === 'upstream' ? 'upstream' : 'ours')) && !existsSync(path)) {
		console.error(`No ${name === 'upstream' ? 'baseline' : 'build of this server'} at ${path}. Run ${name === 'upstream' ? 'npm run bench:setup' : 'npm run build'} first.`);
		process.exit(2);
	}
}

if (!claude) {
	console.error('Needs the Claude Code CLI (`claude`), signed in: each run is a headless `claude -p` session.');
	process.exit(2);
}

// Never quit an app someone is using: the bench opens and quits these itself, so none may be running yet
const selectedTasks = tasks.filter((t) => !only || only.some((o) => t.id.startsWith(o)));
if (selectedTasks.length === 0) {
	console.error(`No task matches --only ${only?.join(',')}; the tasks are ${tasks.map((t) => t.id).join(', ')}`);
	process.exit(2);
}

const busy = selectedTasks.filter((t) => t.inUse()).map((t) => t.app);
if (busy.length > 0) {
	console.error(`Not starting: ${busy.join(', ')} ${busy.length > 1 ? 'are' : 'is'} already running. The bench quits these apps between runs, so save and quit ${busy.length > 1 ? 'them' : 'it'} first.`);
	process.exit(2);
}

const records = [];
for (const task of selectedTasks) {
	for (let rep = 1; rep <= reps; rep++) {
		// A fresh memory for the cold run; the warm run reuses what the cold run left
		const memoryDir = mkdtempSync(join(tmpdir(), 'cu-real-memory-'));
		for (const condition of conditions) {
			// eslint-disable-next-line no-await-in-loop
			records.push(await runOne(task, condition, rep, memoryDir));
		}
	}
}

rmSync(benchDir, {recursive: true, force: true});
const summary = (rs) => {
	const avg = (f) => rs.reduce((s, r) => s + (f(r) ?? 0), 0) / rs.length;
	return `${`${rs.filter((r) => r.pass).length}/${rs.length}`.padStart(5)}  ${avg((r) => r.wall_s).toFixed(1).padStart(6)} s  ${avg((r) => r.tool_calls).toFixed(1).padStart(5)} calls  ${avg((r) => r.screenshots).toFixed(1).padStart(4)} shots  $${avg((r) => r.cost_usd).toFixed(3)}`;
};

for (const task of [...new Set(records.map((r) => r.task))]) {
	console.log(`\n${task}`);
	for (const c of conditions) {
		console.log(`  ${c.padEnd(10)} ${summary(records.filter((r) => r.task === task && r.condition === c))}`);
	}
}

console.log('\nall tasks');
for (const c of conditions) {
	console.log(`  ${c.padEnd(10)} ${summary(records.filter((r) => r.condition === c))}`);
}

console.log(`\nresults: ${resultsPath}`);
if (!existsSync(resultsPath)) {
	process.exit(1);
}
