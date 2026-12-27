#!/usr/bin/env node
/* eslint-disable camelcase */
// First-person simulation job with the model in the loop (macOS): a Roblox Studio play test in a
// village with cardboard packages lying around, people walking about, wooden crates and red things
// as decoys, and a DROP-OFF counter. Claude, through this server alone (`claude -p`), must pick up
// three packages (walk up to one, press E) and deliver them at the counter (walk up, press E). The
// check is the game's own log: packages delivered, not what the model says.
//
// Run it with and without the detector to compare (without, walk_to and detect aren't offered):
//   npm run build
//   COMPUTER_USE_MCP_DETECTOR=model.onnx node bench/sim/job.mjs --label detector --reps 3
//   node bench/sim/job.mjs --label screenshots --reps 3
//   node bench/sim/job.mjs --agent skydive --label skydive --reps 3   (Skydive; see bench/real/skydive.mjs)
//   node bench/sim/job.mjs --agent opensky --label opensky --reps 3 --model gpt-6.1-terra --plan chatgpt-pro   (Opensky; see bench/real/opensky.mjs)
//   ... --memory DIR: keep memory per layout in DIR, so running the same layouts again replays what worked
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {resolveClaude} from '../real/jobs.mjs';
import {quitStudio, startGame, studioRunning} from '../fps/studio.mjs';
import {writePlace} from './place.mjs';
import {runSkydive, skydiveProblem} from '../real/skydive.mjs';
import {openskyProblem, openskyVersion, runOpensky} from '../real/opensky.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '2'));
const model = arg('model', process.argv.includes('opensky') ? 'gpt-6.1-terra' : 'claude-sonnet-5-5');
const server = resolve(arg('server', join(root, 'dist', 'main.js')));
const label = arg('label', 'run');
const outDir = resolve(arg('out', join('/tmp', 'cu-sim-job')));
const timeoutS = Number(arg('timeout', '600'));
const firstSeed = Number(arg('seed', '201'));
const budget = arg('budget', '4');
const memoryRoot = arg('memory') && resolve(arg('memory'));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');

// --train: no detector given; Claude is asked to train one first (train_detector), then do the job
const train = process.argv.includes('--train');
const trainPrompt = 'This game has no detector yet: first use train_detector to teach detect and walk_to the cardboard packages, the DROP-OFF counter and the people, wait for it to finish, then do the job with walk_to. ';
const prompt = 'Roblox Studio is running a first-person play test (the mouse turns the camera; W/A/S/D walk). Cardboard packages are lying around the village. Pick up 3 of them (walk up to a package and press E when the "Pick up" prompt shows) and deliver them at the DROP-OFF counter (walk up to it and press E when "Drop off" shows). Wooden crates are not packages. Tell me "done" once all 3 are delivered. Only work in the play test: don\'t stop it, don\'t use Studio\'s menus or other windows.';

// --agent skydive: the same job through Skydive (the ChatGPT app's live computer use), scored by the same game log;
// --agent opensky: through Opensky, driven the same way (bench/real/opensky.mjs)
const agent = arg('agent', 'claude');
const screenAgent = agent === 'skydive' || agent === 'opensky';
const problem = {skydive: skydiveProblem, opensky: openskyProblem}[agent]?.();
if (problem) {
	console.error(`${agent} can't run here: ${problem}`);
	process.exit(2);
}

const plan = arg('plan');
const appVersion = agent === 'opensky' ? openskyVersion() : undefined;
const claude = screenAgent ? {command: '', prefix: []} : resolveClaude();
if (!claude) {
	console.error('Needs the Claude Code CLI (`claude`), signed in.');
	process.exit(2);
}

if (studioRunning()) {
	console.error('Not starting: Roblox Studio is already running. The job opens and kills Studio itself.');
	process.exit(2);
}

async function runOne(rep) {
	const seed = firstSeed + rep - 1;
	const runDir = join(outDir, `${label}-${rep}-${Date.now()}`);
	mkdirSync(join(runDir, 'work'), {recursive: true});
	const game = await startGame(join(runDir, 'sim.rbxlx'), {write: (p) => writePlace(p, {mode: 'play', seed})});
	if (screenAgent) {
		const lastDelivered = () => Number(game.poll().findLast((r) => r.kind === 'deliver')?.delivered ?? 0);
		const run = await (agent === 'opensky' ? runOpensky : runSkydive)({prompt, check: () => lastDelivered() >= 3}, {timeoutS, evidence: join(runDir, 'pass.png')});
		const st = await game.settled();
		const pickups = game.poll().filter((r) => r.kind === 'pickup').length;
		quitStudio();
		const delivered = Math.max(st?.delivered ?? 0, lastDelivered());
		const record = {
			label, rep, seed, agent, pass: delivered >= 3, delivered, pickups,
			wall_s: Math.round(run.wallMs / 100) / 10, start_s: run.startMs === undefined ? undefined : Math.round(run.startMs / 100) / 10,
			...(run.connectMs === undefined ? {} : {connect_s: Math.round(run.connectMs / 100) / 10}),
			...(run.appError ? {app_error: run.appError} : {}), ...(run.frontApps ? {front_apps: run.frontApps} : {}),
			...(agent === 'opensky' ? {model, ...(plan ? {plan} : {}), app_version: appVersion} : {}),
			answer: run.answer.slice(0, 300), infra_error: run.infraError, timed_out: !run.pass && run.wallMs >= timeoutS * 1000, run_dir: runDir,
		};
		writeFileSync(join(runDir, 'events.jsonl'), run.events.map((e) => JSON.stringify(e)).join('\n'));
		appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
		console.error(`${record.infra_error ? `SKIP (${record.infra_error})` : record.pass ? 'PASS' : 'FAIL'} ${label} #${rep} (seed ${seed}): ${delivered}/3 delivered, ${pickups} picked up, ${record.wall_s} s (+${record.start_s} s start)`);
		return record;
	}

	// --memory DIR: memory kept per layout across runs (a second pass on a layout starts with what the first kept); else fresh
	const env = {COMPUTER_USE_MCP_MEMORY_DIR: memoryRoot ? join(memoryRoot, `seed-${seed}`) : join(runDir, 'memory')};
	for (const k of ['COMPUTER_USE_MCP_DETECTOR', 'COMPUTER_USE_MCP_TRAINER_PYTHON', 'COMPUTER_USE_MCP_TRAIN_DIR', 'COMPUTER_USE_MCP_WALK_TRACE']) {
		if (process.env[k]) {
			env[k] = process.env[k];
		}
	}

	const mcpConfig = join(runDir, 'mcp.json');
	writeFileSync(mcpConfig, JSON.stringify({mcpServers: {cu: {command: process.execPath, args: [server], env}}}));
	const t0 = Date.now();
	const child = spawn(claude.command, [
		...claude.prefix,
		'-p',
		train ? trainPrompt + prompt : prompt,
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
		budget,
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
	const st = await game.settled();
	const pickups = game.poll().filter((r) => r.kind === 'pickup').length;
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
	const delivered = st?.delivered ?? 0;
	const record = {
		label,
		rep,
		seed,
		pass: delivered >= 3,
		delivered,
		pickups,
		wall_s: Math.round(wallMs / 100) / 10,
		tool_calls: toolUses.length,
		screenshots: toolUses.filter((u) => u.input?.action === 'get_screenshot').length,
		walk_to: toolUses.filter((u) => u.input?.action === 'walk_to').length,
		actions: toolUses.map((u) => u.input?.action ?? u.name).join(','),
		turns: final?.num_turns,
		cost_usd: final?.total_cost_usd,
		answer: (typeof final?.result === 'string' ? final.result : '').slice(0, 200),
		timed_out: wallMs >= timeoutS * 1000,
		run_dir: runDir,
	};
	writeFileSync(join(runDir, 'events.jsonl'), out);
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${label} #${rep} (seed ${seed}): ${delivered}/3 delivered, ${pickups} picked up, ${record.wall_s} s, ${record.tool_calls} calls (${record.screenshots} screenshots, ${record.walk_to} walk_to), $${(record.cost_usd ?? 0).toFixed(3)}`);
	return record;
}

const records = [];
for (let rep = 1; rep <= reps; rep++) {
	// eslint-disable-next-line no-await-in-loop
	const record = await runOne(rep);
	if (record.tool_calls === 0 && /authenticat|log ?in/i.test(record.answer)) {
		console.error(`Stopped: claude could not sign in (${record.answer.slice(0, 120)})`);
		process.exit(2);
	}

	records.push(record);
}

const avg = (k) => Math.round((records.reduce((s, r) => s + (r[k] ?? 0), 0) / records.length) * 100) / 100;
console.log(JSON.stringify({
	label, model, passed: `${records.filter((r) => r.pass).length}/${records.length}`, delivered: avg('delivered'), wall_s: avg('wall_s'), tool_calls: avg('tool_calls'), screenshots: avg('screenshots'), cost_usd: avg('cost_usd'), results: resultsPath,
}, null, 2));
