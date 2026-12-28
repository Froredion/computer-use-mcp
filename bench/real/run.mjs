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
//   npm run bench:real -- [--reps 2] [--only T1,T3] [--conditions upstream,ours-cold,ours-warm] [--model claude-sonnet-5-5] [--upstream path/to/main.js] [--ours path/to/main.js] [--no-thinking]
//   npm run bench:real -- --agent codex --model gpt-6.1-terra --conditions ours-cold [--fast]   (an OpenAI model, through `codex exec`; --fast for Codex's Fast mode)
//   npm run bench:real -- --agent agy --model gemini-helium-low --conditions ours-cold   (a Gemini model, through the Antigravity CLI `agy -p`, signed in with `agy login`)
//   npm run bench:real -- --agent skydive --conditions skydive   (macOS: Skydive, the ChatGPT app's live computer use; see skydive.mjs)
//   npm run bench:real -- --agent opensky --conditions opensky --model gpt-6.1-terra --plan chatgpt-pro   (macOS: Opensky, driven like Skydive; see opensky.mjs; --model/--plan only label the records: set them to what its Settings → Your AI shows)
//   npm run bench:real -- --edge-profile     (Windows: open the bench's Edge profile once, to dismiss its first-run screens)
//
// It drives this computer's real screen: run it only when nothing private is on screen.
import {spawn} from 'node:child_process';
import {
	appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	buaDiveAnswer, edgeProfileDir, macJobs, openEdgeProfile, resolveAgy, resolveBuaDive, resolveClaude, resolveCodex, sh, windowsJobs,
} from './jobs.mjs';
import {runSkydive, skydiveProblem} from './skydive.mjs';
import {openskyProblem, openskyVersion, runOpensky} from './opensky.mjs';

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
// Which CLI drives the model: Claude Code (`claude -p`), the Codex CLI (`codex exec`, signed in with a ChatGPT plan),
// the Antigravity CLI (`agy -p`, signed in with a Google account),
// or no CLI: Skydive in the ChatGPT app, given the prompt like a person would (skydive.mjs),
// or a whole agent of its own: BUA Dive (`buadive.exe run`, Windows), with the model its settings name (Gemini Helium Low by default here)
const agent = arg('agent', 'claude');
if (!['claude', 'codex', 'agy', 'skydive', 'buadive', 'opensky'].includes(agent)) {
	console.error(`--agent is claude, codex, agy, skydive, buadive or opensky, not ${agent}`);
	process.exit(2);
}

const model = arg('model', {
	codex: 'gpt-6.1-terra', agy: 'gemini-helium-low', skydive: 'skydive', buadive: 'gemini-helium', opensky: 'gpt-6.1-terra',
}[agent] ?? 'claude-sonnet-5-5');
// Opensky: which sign-in and plan it ran on (labels the records), and its version
const plan = arg('plan');
const appVersion = agent === 'opensky' ? openskyVersion() : undefined;
// Codex's Fast mode (sent as the priority service tier, about 1.5x on a ChatGPT plan); --ignore-user-config drops the user's own setting
const fast = process.argv.includes('--fast');
const only = arg('only')?.split(',');
// BUA Dive and Opensky bring their own tools: no server to compare, one condition
const conditions = arg('conditions', ['buadive', 'opensky'].includes(agent) ? agent : 'upstream,ours-cold,ours-warm').split(',');
const servers = {
	upstream: resolve(arg('upstream', join(here, '../../.bench-baseline/dist/main.js'))),
	ours: resolve(arg('ours', join(here, '../../dist/main.js'))),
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
const claude = agent === 'claude' ? resolveClaude() : undefined;
const codex = agent === 'codex' ? resolveCodex() : undefined;
const agy = agent === 'agy' ? resolveAgy() : undefined;
const buaDive = agent === 'buadive' ? resolveBuaDive() : undefined;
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

// --no-thinking: Claude without extended thinking (MAX_THINKING_TOKENS=0 doesn't turn it off; this setting does)
const noThinking = process.argv.includes('--no-thinking');

function claudeArgs(prompt, server, env, runDir) {
	const mcpConfig = join(runDir, 'mcp.json');
	writeFileSync(mcpConfig, JSON.stringify({mcpServers: {cu: {command: process.execPath, args: [server], env}}}));
	return [
		'-p',
		prompt,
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
		...(noThinking ? ['--settings', JSON.stringify({alwaysThinkingEnabled: false})] : []),
	];
}

/**
 * The Codex equivalent of the Claude run: the user's config.toml ignored (so none of their MCP servers,
 * hooks or plugins load), only the server under test connected, and Codex's own ways to act on the
 * computer switched off (shell, its built-in computer and browser use, apps, plugins), so the model
 * has nothing but the server's tools, as with `claude --tools ""`.
 */
function codexArgs(prompt, server, env) {
	const toml = (v) => JSON.stringify(v);
	const envEntries = Object.entries(env).map(([k, v]) => `${toml(k)} = ${toml(v)}`).join(', ');
	const off = ['shell_tool', 'unified_exec', 'computer_use', 'browser_use', 'browser_use_external', 'in_app_browser', 'apps', 'plugins', 'image_generation', 'multi_agent', 'tool_suggest', 'skill_search', 'goals', 'hooks', 'sleep_tool'];
	return [
		'exec',
		'--json',
		'--ignore-user-config',
		'--skip-git-repo-check',
		'--ephemeral',
		'-m',
		model,
		...(fast ? ['-c', 'service_tier="fast"'] : []),
		'-c',
		'approval_policy="never"',
		'-c',
		'sandbox_mode="read-only"',
		'-c',
		'web_search="disabled"',
		...off.flatMap((f) => ['--disable', f]),
		'-c',
		`mcp_servers.cu.command=${toml(process.execPath)}`,
		'-c',
		`mcp_servers.cu.args=[${toml(server)}]`,
		'-c',
		`mcp_servers.cu.env={${envEntries}}`,
		'-c',
		'mcp_servers.cu.tool_timeout_sec=120',
		// Codex asks before each MCP call unless told not to, and with approval_policy "never" a question means a refusal
		'-c',
		'mcp_servers.cu.default_tools_approval_mode="approve"',
		prompt,
	];
}

/**
 * The Antigravity equivalent: `agy` has no flag for MCP servers or for switching its own tools off, so the server
 * goes in the run's workspace (`.agents/mcp_config.json`, loaded on top of the user's global file) and permission
 * rules stand in for the rest: our two tools allowed, its shell, file writes, browser and web denied. In print mode
 * anything else that needs approval is refused, not asked. It loads MCP tools lazily: one `read_file` of the
 * tool's cached schema, then `call_mcp_tool` for each call.
 */
function agyArgs(prompt, server, env, work) {
	mkdirSync(join(work, '.agents'), {recursive: true});
	writeFileSync(join(work, '.agents', 'mcp_config.json'), JSON.stringify({
		mcpServers: {
			cu: {
				command: process.execPath, args: [server], env, timeoutSeconds: 120,
			},
		},
	}));
	const settings = {
		toolPermission: 'request-review',
		permissions: {
			allow: ['mcp(cu/computer)', 'mcp(cu/memory)'],
			deny: ['command(*)', 'write_file(*)', 'browser(*)', 'web(*)'],
		},
	};
	return ['-p', prompt, '--model', model, '--output-format', 'stream-json', '--disable-slash-commands', '--settings', JSON.stringify(settings)];
}

/** Antigravity's stream: tool steps (MCP calls go through `call_mcp_tool`) and a result with the reply and token usage. */
function readAgy(events) {
	const steps = events.filter((e) => e.event === 'step_update' && e.step_update?.step_type === 'tool' && e.step_update.state === 'DONE').map((e) => e.step_update);
	const final = events.findLast((e) => e.event === 'result')?.result;
	return {
		answer: final?.response ?? '',
		toolUses: steps.filter((s) => s.tool_name === 'call_mcp_tool').map((s) => ({
			name: s.tool_info?.parameters?.ToolName, input: s.tool_info?.parameters?.Arguments ?? {}, failed: Boolean(s.tool_info?.error ?? s.error),
		})),
		turns: final?.num_turns,
		cost: undefined,
		tokens: final?.usage?.total_tokens,
	};
}

function readClaude(events) {
	const final = events.findLast((e) => e.type === 'result');
	return {
		answer: typeof final?.result === 'string' ? final.result : '',
		toolUses: events.filter((e) => e.type === 'assistant').flatMap((e) => e.message?.content ?? []).filter((c) => c.type === 'tool_use'),
		turns: final?.num_turns,
		cost: final?.total_cost_usd,
		tokens: final?.usage && (final.usage.input_tokens ?? 0) + (final.usage.cache_read_input_tokens ?? 0) + (final.usage.cache_creation_input_tokens ?? 0) + (final.usage.output_tokens ?? 0),
	};
}

/** Codex's `--json` stream: items (messages, MCP tool calls) and one turn.completed with token usage. A ChatGPT plan has no per-run price. */
function readCodex(events) {
	const items = events.filter((e) => e.type === 'item.completed').map((e) => e.item ?? {});
	const parse = (a) => {
		if (typeof a !== 'string') {
			return a ?? {};
		}

		try {
			return JSON.parse(a);
		} catch {
			return {};
		}
	};

	const usage = events.filter((e) => e.type === 'turn.completed').map((e) => e.usage ?? {});
	return {
		answer: items.filter((i) => i.type === 'agent_message').map((i) => i.text ?? '').at(-1) ?? '',
		toolUses: items.filter((i) => i.type === 'mcp_tool_call').map((i) => ({name: i.tool, input: parse(i.arguments), failed: i.status === 'failed'})),
		turns: usage.length,
		cost: undefined,
		tokens: usage.reduce((s, u) => s + (u.input_tokens ?? 0) + (u.output_tokens ?? 0), 0) || undefined,
	};
}

/**
 * Splits a CLI run's wall time on the clock Skydive's is read on: boot (start until the session is up: the CLI's
 * first event), work (from there until the last tool call came back) and answer (writing the reply and exiting).
 * Skydive's clock starts after its session is up and stops when its answer shows, so its time is all work.
 */
function splitClock(out, arrivals, wallMs) {
	const lines = out.split('\n').filter(Boolean);
	let lastTool;
	for (const [i, l] of lines.entries()) {
		let e;
		try {
			e = JSON.parse(l);
		} catch {
			continue;
		}

		// Claude: a tool result comes back as a user message; Codex: an item.completed for an MCP call; Antigravity: a finished call_mcp_tool step
		if ((e.type === 'user' && JSON.stringify(e.message?.content ?? '').includes('tool_result')) || (e.type === 'item.completed' && e.item?.type === 'mcp_tool_call')
			|| (e.event === 'step_update' && e.step_update?.tool_name === 'call_mcp_tool' && e.step_update.state === 'DONE')) {
			lastTool = arrivals[i];
		}
	}

	const boot = arrivals[0] ?? wallMs;
	const end = lastTool ?? boot;
	const s = (ms) => Math.round(ms / 100) / 10;
	return {boot_s: s(boot), work_s: s(Math.max(0, end - boot)), answer_s: s(Math.max(0, wallMs - end))};
}

/** A Skydive or Opensky run: no tool calls to count, only the time from Return to the checker passing (see skydive.mjs, opensky.mjs). */
async function runOneSkydive(task, condition, rep, runDir) {
	const run = agent === 'opensky' ? runOpensky : runSkydive;
	const {pass, wallMs, startMs, waitedMs, connectMs, appError, frontApps, answer, events, infraError} = await run(task, {evidence: join(runDir, 'pass.png')});
	const record = {
		task: task.id,
		os: platform.os,
		condition,
		rep,
		pass,
		wall_s: Math.round(wallMs / 100) / 10,
		...(startMs === undefined ? {} : {start_s: Math.round(startMs / 100) / 10}),
		// Skydive's clock already runs from Return to its answer on screen: all of it is work
		boot_s: startMs === undefined ? undefined : Math.round(startMs / 100) / 10,
		work_s: Math.round(wallMs / 100) / 10,
		answer_s: 0,
		tool_calls: 0,
		screenshots: 0,
		// Opensky connects after Return (Skydive before): that part of work_s, for a like-for-like reading
		...(connectMs === undefined ? {} : {connect_s: Math.round(connectMs / 100) / 10}),
		// Opensky: its own give-up message, and every app seen in front during the run (another app there means someone else used the screen)
		...(appError ? {app_error: appError} : {}),
		...(waitedMs ? {waited_for_quiet_s: Math.round(waitedMs / 1000)} : {}),
		...(frontApps ? {front_apps: frontApps} : {}),
		agent,
		model,
		...(plan ? {plan} : {}),
		...(appVersion ? {app_version: appVersion} : {}),
		infra_error: infraError,
		answer: answer.slice(0, 300),
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n'));
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${infraError ? `SKIP (${infraError})` : pass ? 'PASS' : 'FAIL'} ${task.id} ${condition} #${rep}: ${record.wall_s} s`);
	task.quit();
	return record;
}

/**
 * A BUA Dive run: `buadive.exe run GOAL` with its own tools and loop, no MCP server. It prints a banner once its
 * local engines are up (boot), works, then prints its trace and exits (non-zero when it thinks it failed). Its
 * time is all work from the banner on, like Skydive's; the checker reads the trace (see buaDiveAnswer).
 */
async function runOneBuaDive(task, condition, rep, runDir) {
	const effort = arg('effort', 'low');
	const t0 = Date.now();
	const child = spawn(buaDive.command, [...buaDive.prefix, 'run', task.prompt, '--model', model, '--effort', effort, '--trace-out', join(runDir, 'trace.md')], {
		cwd: runDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
	});
	let out = '';
	let err = '';
	let bannerMs;
	child.stdout.on('data', (d) => {
		out += d;
		bannerMs ??= out.includes('=== BUA Dive Run') ? Date.now() - t0 : undefined;
	});
	child.stderr.on('data', (d) => {
		err += d;
	});
	const timer = setTimeout(() => stop(child), 420_000);
	const code = await new Promise((r) => {
		child.on('close', r);
	});
	clearTimeout(timer);
	const wallMs = Date.now() - t0;
	const answer = buaDiveAnswer(out);
	let pass = false;
	try {
		pass = Boolean(task.check(answer));
	} catch {
		pass = false;
	}

	if (!pass && existsSync(benchDir)) {
		cpSync(benchDir, join(runDir, 'bench-dir'), {recursive: true});
	}

	const s = (ms) => Math.round(ms / 100) / 10;
	const boot = bannerMs ?? 0;
	const record = {
		task: task.id,
		os: platform.os,
		condition,
		rep,
		pass,
		wall_s: s(wallMs),
		boot_s: s(boot),
		work_s: s(wallMs - boot),
		answer_s: 0,
		// Its own count, from the trace's metrics line ("calls=2")
		tool_calls: Number(/\bcalls=(\d+)/.exec(out)?.[1] ?? 0),
		screenshots: (out.match(/Tool: `screenshot/g) ?? []).length,
		exit_code: code,
		agent,
		model,
		effort,
		answer: answer.slice(-300),
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'stdout.txt'), out);
	writeFileSync(join(runDir, 'stderr.log'), err.slice(-20_000));
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${pass ? 'PASS' : 'FAIL'} ${task.id} ${condition} #${rep}: ${record.wall_s} s, ${record.tool_calls} calls, exit ${code}`);
	task.quit();
	return record;
}

async function runOne(task, condition, rep, memoryDir) {
	await setup(task);
	const runDir = mkdtempSync(join(tmpdir(), `cu-real-${task.id}-${condition}-`));
	if (agent === 'skydive' || agent === 'opensky') {
		return runOneSkydive(task, condition, rep, runDir);
	}

	if (agent === 'buadive') {
		return runOneBuaDive(task, condition, rep, runDir);
	}

	const work = join(runDir, 'work');
	mkdirSync(work);
	const server = condition === 'upstream' ? servers.upstream : servers.ours;
	const env = condition === 'upstream' ? {} : {COMPUTER_USE_MCP_MEMORY_DIR: memoryDir};
	const t0 = Date.now();
	const child = agent === 'codex'
		// Codex only logs "model at capacity" (and then waits minutes to retry) at info level
		? spawn(codex.command, [...codex.prefix, ...codexArgs(task.prompt, server, env)], {
			cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: {...process.env, RUST_LOG: 'info'},
		})
		: agent === 'agy'
			? spawn(agy.command, [...agy.prefix, ...agyArgs(task.prompt, server, env, work)], {cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true})
			: spawn(claude.command, [...claude.prefix, ...claudeArgs(task.prompt, server, env, runDir)], {cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
	let out = '';
	// When each line of the event stream arrived (ms from the start), to split a run into model and tool time
	const arrivals = [];
	let pending = '';
	let err = '';
	let infraError;
	child.stdout.on('data', (d) => {
		out += d;
		pending += d;
		const lines = pending.split('\n');
		pending = lines.pop();
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]) {
				arrivals.push(Date.now() - t0);
			}
		}
	});
	child.stderr.on('data', (d) => {
		// Keep errors and retries only: Codex's info log also names the signed-in account
		err += String(d).split('\n').filter((l) => /ERROR|WARN|capacity|retry/i.test(l) && !/user\.email|account_id/.test(l)).map((l) => `${l.slice(0, 400)}\n`).join('');
		// Codex retries a model at capacity after minutes; a run that hit it measures the service, not the job
		if (!infraError && /at capacity|retrying sampling request/i.test(err)) {
			infraError = 'model at capacity';
			stop(child);
		}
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
	const {answer, toolUses, turns, cost, tokens} = {codex: readCodex, agy: readAgy}[agent]?.(events) ?? readClaude(events);
	const clock = splitClock(out, arrivals, wallMs);
	let pass = false;
	try {
		// A right answer with no working tool call means the model skipped the app (4821 × 37 it can do itself)
		pass = toolUses.some((u) => !u.failed) && Boolean(task.check(answer));
	} catch {
		pass = false;
	}

	// A failed run keeps what it left in the bench folder, to see why the check didn't pass
	if (!pass && existsSync(benchDir)) {
		cpSync(benchDir, join(runDir, 'bench-dir'), {recursive: true});
	}

	const record = {
		task: task.id,
		os: platform.os,
		condition,
		rep,
		pass,
		wall_s: Math.round(wallMs / 100) / 10,
		...clock,
		tool_calls: toolUses.length,
		screenshots: toolUses.filter((u) => u.input?.action === 'get_screenshot').length,
		actions: toolUses.map((u) => u.input?.action ?? u.name).join(','),
		turns,
		cost_usd: cost,
		tokens,
		agent,
		model,
		fast,
		infra_error: infraError,
		answer: answer.slice(0, 200),
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), out);
	writeFileSync(join(runDir, 'arrivals.json'), JSON.stringify(arrivals));
	writeFileSync(join(runDir, 'stderr.log'), err);
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${infraError ? `SKIP (${infraError})` : pass ? 'PASS' : 'FAIL'} ${task.id} ${condition} #${rep}: ${record.wall_s} s, ${record.tool_calls} calls (${record.screenshots} screenshots), $${(record.cost_usd ?? 0).toFixed(3)}`);
	task.quit();
	return record;
}

for (const [name, path] of Object.entries(servers)) {
	if (conditions.some((c) => c.startsWith(name === 'upstream' ? 'upstream' : 'ours')) && !existsSync(path)) {
		console.error(`No ${name === 'upstream' ? 'baseline' : 'build of this server'} at ${path}. Run ${name === 'upstream' ? 'npm run bench:setup' : 'npm run build'} first.`);
		process.exit(2);
	}
}

if (agent === 'claude' && !claude) {
	console.error('Needs the Claude Code CLI (`claude`), signed in: each run is a headless `claude -p` session.');
	process.exit(2);
}

if (agent === 'skydive' && skydiveProblem()) {
	console.error(skydiveProblem());
	process.exit(2);
}

if (agent === 'agy' && !agy) {
	console.error('Needs the Antigravity CLI (`agy`), signed in (`agy login`): each run is a headless `agy -p` session.');
	process.exit(2);
}

if (agent === 'opensky' && openskyProblem()) {
	console.error(openskyProblem());
	process.exit(2);
}

if (agent === 'buadive' && !buaDive) {
	console.error('Needs BUA Dive installed on Windows (%LOCALAPPDATA%\\Programs\\BUA Dive\\buadive.exe, from github.com/AliSharjeell/BUADive releases), with a provider signed in in its settings.');
	process.exit(2);
}

if (agent === 'codex' && !codex) {
	console.error('Needs the Codex CLI (`codex`), signed in (`codex login`): each run is a headless `codex exec` session.');
	process.exit(2);
}

// Never quit an app someone is using: the bench opens and quits these itself, so none may be running yet
// Held-out jobs (H…) run only when --only names them, so a default run stays comparable with earlier ones
const selectedTasks = tasks.filter((t) => (only ? only.some((o) => t.id.startsWith(o)) : !t.heldOut));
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
			// A run the model service turned away (at capacity) is tried again after a pause, a few times
			let record;
			for (let attempt = 1; attempt <= 4; attempt++) {
				// eslint-disable-next-line no-await-in-loop
				record = await runOne(task, condition, rep, memoryDir);
				if (!record.infra_error || attempt === 4) {
					break;
				}

				console.error(`  model at capacity; trying again in 90 s (attempt ${attempt + 1} of 4)`);
				// eslint-disable-next-line no-await-in-loop
				await sleep(90_000);
			}

			records.push(record);
		}
	}
}

rmSync(benchDir, {recursive: true, force: true});
const summary = (all) => {
	// Runs the model service refused (at capacity) measure nothing about the job: leave them out, but say how many
	const rs = all.filter((r) => !r.infra_error);
	const skipped = all.length - rs.length;
	const avg = (f) => rs.reduce((s, r) => s + (f(r) ?? 0), 0) / (rs.length || 1);
	const price = agent === 'codex' || agent === 'agy' ? `${Math.round(avg((r) => r.tokens) / 1000)}k tokens` : `$${avg((r) => r.cost_usd).toFixed(3)}`;
	// Work: the same clock for every agent (see splitClock); boot and answer are each side's own overhead
	const work = rs.some((r) => r.work_s !== undefined) ? `  work ${avg((r) => r.work_s).toFixed(1).padStart(5)} s (boot ${avg((r) => r.boot_s).toFixed(1)}, answer ${avg((r) => r.answer_s).toFixed(1)})` : '';
	return `${`${rs.filter((r) => r.pass).length}/${rs.length}`.padStart(5)}  ${avg((r) => r.wall_s).toFixed(1).padStart(6)} s${work}  ${avg((r) => r.tool_calls).toFixed(1).padStart(5)} calls  ${avg((r) => r.screenshots).toFixed(1).padStart(4)} shots  ${price}${skipped ? `  (${skipped} skipped: model at capacity)` : ''}`;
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
