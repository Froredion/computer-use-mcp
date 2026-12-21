#!/usr/bin/env node
/* eslint-disable camelcase, no-await-in-loop -- a sequential benchmark script; snake_case results like bench/real */
// Model-free stability test of walk_to in a first-person Roblox simulation (macOS): the real MCP
// server over stdio, called exactly as a model would call it, with the job's own steps (walk to a
// package and press E, three times, then walk to the drop-off counter and press E). The game's log
// says what really happened: packages picked up and delivered, not what the server reports.
//
// Each launch is a new layout (seed); a layout has 6 packages, so 2 rounds of 3 per launch.
//
//   npm run build && COMPUTER_USE_MCP_DETECTOR=model.onnx node bench/sim/probes.mjs --launches 5 [--out DIR]
import {appendFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {quitStudio, startGame, studioRunning} from '../fps/studio.mjs';
import {writePlace} from './place.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : fallback;
};

const server = resolve(arg('server', join(root, 'dist', 'main.js')));
const out = resolve(arg('out', join('/tmp', `cu-sim-probes-${Date.now()}`)));
const launches = Number(arg('launches', '5'));
const firstSeed = Number(arg('seed', '101'));
const rounds = Number(arg('rounds', '2'));
mkdirSync(out, {recursive: true});
const results = join(out, 'results.jsonl');
const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

if (!process.env.COMPUTER_USE_MCP_DETECTOR) {
	console.error('Set COMPUTER_USE_MCP_DETECTOR to the trained model (.onnx with its .json).');
	process.exit(2);
}

if (studioRunning()) {
	console.error('Not starting: Roblox Studio is already running; this bench opens and kills it.');
	process.exit(2);
}

for (let launch = 0; launch < launches; launch++) {
	const seed = firstSeed + launch;
	const client = new Client({name: 'sim-probes', version: '1'});
	await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env: {...process.env, COMPUTER_USE_MCP_MEMORY_DIR: join(out, 'memory')}}));
	let game;
	try {
		game = await startGame(join(out, `sim-${seed}.rbxlx`), {write: (p) => writePlace(p, {mode: 'play', seed})});
	} catch (error) {
		console.error(`launch ${seed}: ${error.message}`);
		quitStudio();
		await client.close();
		continue;
	}

	const events = (kind) => game.poll().filter((r) => r.kind === kind);
	const call = async (args) => {
		const t0 = performance.now();
		const r = await client.callTool({name: 'computer', arguments: args});
		const text = r.content?.[0]?.text ?? '';
		let body;
		try {
			body = JSON.parse(text);
		} catch {
			body = {error: text.slice(0, 300)};
		}

		return {...body, call_ms: Math.round(performance.now() - t0), is_error: Boolean(r.isError)};
	};

	try {
		for (let round = 0; round < rounds; round++) {
			const tRound = performance.now();
			// Three packages, then the counter: each with one retry, as an agent would on a failure
			const steps = [['package', 3], ['counter', 1]];
			for (const [cls, times] of steps) {
				for (let i = 0; i < times; i++) {
					for (let attempt = 0; attempt < 2; attempt++) {
						const before = {pickups: events('pickup').length, delivers: events('deliver').length};
						// Could it be seen from here at all (turning around)? Else it needs walking around things
						const visible = (game.last('state')?.[`see${cls}`] ?? 0) > 0;
						const r = await call({
							action: 'walk_to', text: cls, press: 'e', distance: cls === 'counter' ? 8 : 4,
						});
						// How far the nearest real one is now: a walk that "arrived" but did nothing stopped at a lookalike, or the key didn't take
						const near = game.last('state')?.[`near${cls}`];
						await sleep(400);
						const after = {pickups: events('pickup').length, delivers: events('deliver').length};
						const worked = cls === 'package' ? after.pickups > before.pickups : after.delivers > before.delivers;
						const rec = {
							seed, round, cls, i, attempt, worked, visible, near, ok: r.ok, error: r.error, distance: r.distance, seconds: r.seconds, call_ms: r.call_ms, frames: r.frames, sidesteps: r.sidesteps, searched_turns: r.searched_turns, pressed: r.pressed,
						};
						appendFileSync(results, `${JSON.stringify(rec)}\n`);
						console.log(`seed ${seed} round ${round} ${cls} #${i + 1} try ${attempt + 1}${visible ? '' : ' (out of sight)'}: ${worked ? 'WORKED' : 'no'} (${r.ok ? `arrived, nearest ${cls} ${near}` : r.error}) ${r.seconds ?? '?'} s, ${r.frames ?? '?'} frames`);
						if (worked) {
							break;
						}
					}
				}
			}

			const st = game.last('state');
			appendFileSync(results, `${JSON.stringify({
				seed, round, summary: true, delivered: st?.delivered, carried: st?.carried, packages_left: st?.packages, seconds: Math.round((performance.now() - tRound) / 100) / 10,
			})}\n`);
			console.log(`seed ${seed} round ${round}: delivered ${st?.delivered} in ${Math.round((performance.now() - tRound) / 1000)} s`);
		}
	} finally {
		quitStudio();
		await client.close();
		await sleep(2000);
	}
}

writeFileSync(join(out, 'done'), '');
console.log(`results: ${results}`);
