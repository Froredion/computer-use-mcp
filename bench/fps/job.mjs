#!/usr/bin/env node
/* eslint-disable camelcase */
// First-person job with the model in the loop (macOS and Windows): a Roblox Studio play test, locked in first
// person, with three red targets around the player (one starts off screen). Claude, through this
// server alone (`claude -p`, no other tools), must shoot all three. The check is the game's own log:
// which targets a click actually hit, not what the model says.
//
//   npm run build && node bench/fps/job.mjs [--reps 2] [--model claude-sonnet-5-5] [--server dist/main.js] [--label before]
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveClaude} from '../real/jobs.mjs';
import {quitStudio, startGame, studioRunning} from './studio.mjs';
import {targets} from './place.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '2'));
const model = arg('model', 'claude-sonnet-5-5');
const server = resolve(arg('server', join(root, 'dist', 'main.js')));
const label = arg('label', 'run');
const outDir = resolve(arg('out', join('/tmp', 'cu-fps-job')));
const timeoutS = Number(arg('timeout', '420'));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');

const prompt = `Roblox Studio is running a first-person play test (the mouse turns the camera). There are ${targets.length} red square targets around you; at least one starts off screen, so look around. Shoot every target: get the crosshair (the centre of the game view) on it and left-click. A target turns green when hit. Tell me "done" when all ${targets.length} are green. Only work in the play test: don't stop it, don't use Studio's menus or other windows.`;

const claude = resolveClaude();
if (!claude) {
	console.error('Needs the Claude Code CLI (`claude`), signed in.');
	process.exit(2);
}

if (studioRunning()) {
	console.error('Not starting: Roblox Studio is already running. The job opens and kills Studio itself, so save and quit it first.');
	process.exit(2);
}

async function runOne(rep) {
	const runDir = join(outDir, `${label}-${rep}-${Date.now()}`);
	mkdirSync(join(runDir, 'work'), {recursive: true});
	const game = await startGame(join(runDir, 'fps-bench.rbxlx'));
	const mcpConfig = join(runDir, 'mcp.json');
	writeFileSync(mcpConfig, JSON.stringify({mcpServers: {cu: {command: process.execPath, args: [server], env: {COMPUTER_USE_MCP_MEMORY_DIR: join(runDir, 'memory')}}}}));

	const t0 = Date.now();
	const child = spawn(claude.command, [
		...claude.prefix,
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
		'3',
	], {cwd: join(runDir, 'work'), stdio: ['ignore', 'pipe', 'pipe']});
	let out = '';
	child.stdout.on('data', (d) => {
		out += d;
	});
	const timer = setTimeout(() => child.kill('SIGTERM'), timeoutS * 1000);
	await new Promise((r) => {
		child.on('close', r);
	});
	clearTimeout(timer);
	const wallMs = Date.now() - t0;
	await game.settled();
	const hits = game.hits();
	const shots = game.clicks().length;
	quitStudio();

	const events = out.split('\n').filter(Boolean).flatMap((l) => {
		try {
			return [JSON.parse(l)];
		} catch {
			return [];
		}
	});
	const final = events.findLast((e) => e.type === 'result');
	const toolUses = events.filter((e) => e.type === 'assistant').flatMap((e) => e.message?.content ?? []).filter((c) => c.type === 'tool_use');
	const record = {
		label,
		rep,
		pass: hits.length === targets.length,
		hits: hits.join(','),
		hits_n: hits.length,
		shots,
		wall_s: Math.round(wallMs / 100) / 10,
		tool_calls: toolUses.length,
		screenshots: toolUses.filter((u) => u.input?.action === 'get_screenshot').length,
		turn_calls: toolUses.filter((u) => ['mouse_move_relative', 'left_click_drag', 'right_click_drag', 'run_sequence', 'aim'].includes(u.input?.action)).length,
		actions: toolUses.map((u) => u.input?.action ?? u.name).join(','),
		turns: final?.num_turns,
		cost_usd: final?.total_cost_usd,
		answer: (typeof final?.result === 'string' ? final.result : '').slice(0, 200),
		timed_out: wallMs >= timeoutS * 1000,
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), out);
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${label} #${rep}: ${hits.length}/${targets.length} hit with ${shots} shots, ${record.wall_s} s, ${record.tool_calls} calls (${record.screenshots} screenshots, ${record.turn_calls} turns), $${(record.cost_usd ?? 0).toFixed(3)}`);
	return record;
}

const records = [];
for (let rep = 1; rep <= reps; rep++) {
	// eslint-disable-next-line no-await-in-loop
	const record = await runOne(rep);
	// A signed-out CLI never reaches the model: stop rather than record it as a failed run
	if (record.tool_calls === 0 && /authenticat|log ?in/i.test(record.answer)) {
		console.error(`Stopped: claude could not sign in (${record.answer.slice(0, 120)})`);
		process.exit(2);
	}

	records.push(record);
}

const avg = (k) => Math.round((records.reduce((s, r) => s + (r[k] ?? 0), 0) / records.length) * 100) / 100;
console.log(JSON.stringify({
	label, model, passed: `${records.filter((r) => r.pass).length}/${records.length}`, avg_hits: avg('hits_n'), wall_s: avg('wall_s'), tool_calls: avg('tool_calls'), screenshots: avg('screenshots'), shots: avg('shots'), cost_usd: avg('cost_usd'), results: resultsPath,
}, null, 2));
