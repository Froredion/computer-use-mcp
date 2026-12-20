#!/usr/bin/env node
/* eslint-disable camelcase, no-await-in-loop, no-plusplus, no-template-curly-in-string -- a sequential benchmark script; its results use snake_case keys like bench/real */
// Model-free probes of the computer tool in a first-person Roblox play test (macOS). They call the
// real MCP server over stdio, exactly as a model would, and read what the game saw from its log:
//
//   turn     mouse_move_relative of several sizes: mouse delta the game received vs what was sent,
//            and degrees turned per screenshot pixel asked for
//   long     one big turn and back: does any of it go missing
//   click    left_click with no coordinate, and run_sequence clicks: how many the game registered
//   aim      a model with perfect vision reads a target's position off the screenshot and sends the
//            offset from the crosshair as mouse_move_relative: how far off does the target end up
//   shot     get_screenshot: where the cursor marker is drawn, against the centre of the game view
//
//   npm run build && node bench/fps/probes.mjs [--server dist/main.js] [--out DIR]
import {mkdirSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {screen} from '@nut-tree-fork/nut-js';
import {
	pixelRatio, quitStudio, startGame, studioRunning,
} from './studio.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : fallback;
};

const server = resolve(arg('server', join(root, 'dist', 'main.js')));
const out = resolve(arg('out', join('/tmp', `cu-fps-probes-${Date.now()}`)));
mkdirSync(out, {recursive: true});

const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});
/**
 * The view's top-left in logical points. Red pixels are split between the on-screen targets by
 * nearest predicted position (from the window's left edge), then each cluster's centre gives an
 * estimate; their mean is returned.
 */
async function locateView(pngBase64, state, scale, vpPerPoint, seed) {
	const {data, info} = await sharp(Buffer.from(pngBase64, 'base64')).removeAlpha().raw().toBuffer({resolveWithObject: true});
	// Target positions in points
	const on = Object.entries(state.targets).filter(([, t]) => t.on).map(([n, t]) => [n, {x: t.x / vpPerPoint, y: t.y / vpPerPoint}]);
	const red = [];
	for (let y = 0; y < info.height; y++) {
		for (let x = 0; x < info.width; x++) {
			const i = ((y * info.width) + x) * 3;
			if (data[i] > 120 && data[i] < 250 && data[i + 1] < 60 && data[i + 2] < 60) { // not the cursor marker (pure red)
				red.push([x * scale, y * scale]);
			}
		}
	}

	// Start from the window's layout (Studio fills the screen; its ribbon is about 180 pt tall), keep
	// only red pixels near where each target should be, and refine: other red on screen (Studio's
	// Stop button, the window's close button) is far from every target
	let origin = seed ?? [0, 180];
	let sums = [];
	for (let round = 0; round < 4; round++) {
		sums = on.map(() => [0, 0, 0]);
		for (const [x, y] of red) {
			on.forEach(([, t], k) => {
				// Wide at first without a seed (the panels differ by platform and layout), then tight
				if (Math.hypot(x - origin[0] - t.x, y - origin[1] - t.y) < (round === 0 && !seed ? 250 : 90)) {
					sums[k][0] += x;
					sums[k][1] += y;
					sums[k][2]++;
				}
			});
		}

		const found = on.map(([, t], k) => (sums[k][2] ? [(sums[k][0] / sums[k][2]) - t.x, (sums[k][1] / sums[k][2]) - t.y] : undefined)).filter(Boolean);
		if (found.length === 0) {
			break;
		}

		origin = [found.reduce((s, o) => s + o[0], 0) / found.length, found.reduce((s, o) => s + o[1], 0) / found.length];
	}

	return origin;
}

const round = (n, d = 2) => Math.round(n * (10 ** d)) / (10 ** d);
const wrap = (deg) => ((((deg + 180) % 360) + 360) % 360) - 180;

if (studioRunning()) {
	console.error('Not starting: Roblox Studio is already running. The probes open and kill Studio themselves, so save and quit it first.');
	process.exit(2);
}

// Logical screen size (points), to relate screenshot pixels and the game's viewport units
const [screenW, screenH] = process.platform === 'win32'
	? [await screen.width(), await screen.height()]
	: execFileSync('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); const f = $.NSScreen.mainScreen.frame; `${f.size.width},${f.size.height}`'], {encoding: 'utf8'}).trim().split(',').map(Number);

const client = new Client({name: 'fps-probes', version: '1'});
await client.connect(new StdioClientTransport({command: process.execPath, args: [server], env: {...process.env, COMPUTER_USE_MCP_MEMORY_DIR: join(out, 'memory')}}));

async function call(args) {
	const t0 = performance.now();
	const r = await client.callTool({name: 'computer', arguments: args});
	const ms = performance.now() - t0;
	if (r.isError) {
		throw new Error(`${args.action} failed: ${JSON.stringify(r.content).slice(0, 300)}`);
	}

	return {r, ms};
}

const results = {server, screen: {w: screenW, h: screenH}};
/** Degrees the camera turns per mouse count; measured by the turn probe (Roblox's default is 0.5). */
let degPerCount = 0.5;
let scale = 1;

/** Turn back to a yaw/pitch, with the bench's own raw mouse events (not the server under test). */
async function face(view) {
	return game.face(view, degPerCount);
}

let game;
try {
	game = await startGame(join(out, 'fps-bench.rbxlx'));
} catch (error) {
	quitStudio();
	await client.close();
	throw error;
}

try {
	// The screenshot's size gives the scale from screenshot pixels to logical points
	const shot = await call({action: 'get_screenshot'});
	const dims = JSON.parse(shot.r.content.find((c) => c.type === 'text').text);
	scale = screenW / dims.image_width;
	writeFileSync(join(out, 'screenshot.png'), Buffer.from(shot.r.content.find((c) => c.type === 'image').data, 'base64'));
	let state = await game.settled();
	// Where the game's view is on screen, independently of the server: the red targets' pixels in the
	// first screenshot, lined up with where the game says they are
	// Roblox's viewport is in points on macOS, in physical pixels on a scaled Windows display
	const vpPerPoint = state.vp.w > screenW ? pixelRatio(screenW) : 1;
	// The mouse is captured, so the cursor sits at the view's centre: a first guess at its origin
	const cursor = JSON.parse((await call({action: 'get_cursor_position'})).r.content.find((c) => c.type === 'text').text);
	const seed = [(cursor.x * scale) - (state.vp.w / 2 / vpPerPoint), (cursor.y * scale) - (state.vp.h / 2 / vpPerPoint)];
	const viewOrigin = await locateView(shot.r.content.find((c) => c.type === 'image').data, state, scale, vpPerPoint, seed);
	// Roblox's viewport may be in points or in physical pixels
	results.scale = {
		screenshot: dims, points_per_screenshot_px: round(scale, 3), viewport: state.vp, viewport_units_per_point: vpPerPoint,
	};

	// ---- shot: where is the cursor marker drawn, against the game view's centre
	// The screenshot marks the cursor; the game's crosshair is the centre of its view, which needn't be the same place
	results.shot = {
		ms: round(shot.ms, 0),
		cursor_marker_at: cursor,
		view_centre_px: [round((viewOrigin[0] + (state.vp.w / 2 / vpPerPoint)) / scale, 0), round((viewOrigin[1] + (state.vp.h / 2 / vpPerPoint)) / scale, 0)],
	};

	const home = game.start;

	// ---- turn
	results.turn = [];
	for (const dx of [20, 100, 400]) {
		const before = await game.settled();
		const {ms} = await call({action: 'mouse_move_relative', offset: [dx, 0]});
		const after = await game.settled();
		const sent = Math.round(dx * scale);
		results.turn.push({
			offset_px: dx,
			sent_counts: sent,
			received: after.dx - before.dx,
			received_ratio: round((after.dx - before.dx) / sent),
			yaw_deg: round(wrap(after.yaw - before.yaw)),
			deg_per_offset_px: round(wrap(after.yaw - before.yaw) / dx, 4),
			ms: round(ms, 0),
		});
		if (dx === 100 && after.dx - before.dx !== 0) {
			degPerCount = Math.abs(wrap(after.yaw - before.yaw) / (after.dx - before.dx));
		}

		await face(home);
	}

	results.deg_per_count = round(degPerCount, 4);
	// What one screenshot pixel is worth near the centre of this view, for comparison
	{
		const st = await game.settled();
		const fovV = 70;
		const focal = (st.vp.h / 2) / Math.tan((fovV / 2) * Math.PI / 180);
		results.deg_per_screenshot_px_at_centre = round(Math.atan(scale * vpPerPoint / focal) * 180 / Math.PI, 4);
		results.deg_per_mouse_move_relative_px = round(degPerCount * scale, 4);
	}

	// ---- long
	{
		const before = await game.settled();
		await call({action: 'mouse_move_relative', offset: [1500, 0]});
		const mid = await game.settled();
		await call({action: 'mouse_move_relative', offset: [-1500, 0]});
		const after = await game.settled();
		const sent = Math.round(1500 * scale);
		results.long = {
			sent_counts: sent,
			received_out: mid.dx - before.dx,
			received_back: after.dx - mid.dx,
			yaw_out_deg: round(wrap(mid.yaw - before.yaw)),
			yaw_net_after_return_deg: round(wrap(after.yaw - before.yaw)),
		};
	}

	await face(home);
	// ---- click: aim at empty sky first so no target is used up
	await face({yaw: home.yaw, pitch: 40});
	{
		const n0 = game.poll().length;
		for (let i = 0; i < 10; i++) {
			await call({action: 'left_click'});
			await sleep(250);
		}

		await game.settled();
		const plain = game.clicks(n0).length;
		const n1 = game.poll().length;
		const steps = [];
		for (let i = 0; i < 10; i++) {
			steps.push({action: 'click'}, {action: 'wait', duration: 0.25});
		}

		await call({action: 'run_sequence', sequence: {tracks: [steps]}});
		await game.settled();
		results.click = {left_click_registered: `${plain}/10`, run_sequence_click_registered: `${game.clicks(n1).length}/10`};
	}

	await face(home);

	// ---- aim: one move per target, from its exact position, then a click to see if it hits
	results.aim = [];
	state = await game.settled();
	for (const name of Object.keys(state.targets)) {
		await face(home);
		state = await game.settled();
		const t = state.targets[name];
		if (!t.on) {
			results.aim.push({target: name, skipped: 'off screen'});
			continue;
		}

		const cx = state.vp.w / 2;
		const cy = state.vp.h / 2;
		const errBefore = Math.hypot(t.x - cx, t.y - cy) / vpPerPoint;
		const offset = [Math.round((t.x - cx) / vpPerPoint / scale), Math.round((t.y - cy) / vpPerPoint / scale)];
		await call({action: 'mouse_move_relative', offset});
		const after = await game.settled();
		const ta = after.targets[name];
		const errAfter = Math.hypot(ta.x - cx, ta.y - cy) / vpPerPoint;
		const n0 = game.poll().length;
		await call({action: 'left_click'});
		await game.settled();
		const click = game.clicks(n0)[0];
		results.aim.push({
			target: name,
			offset_px: offset,
			off_centre_before_pt: round(errBefore, 0),
			off_centre_after_pt: round(errAfter, 0),
			// >1 overshoot, <1 undershoot, along the direction of the move
			turned_fraction: round(1 - ((((ta.x - cx) * (t.x - cx)) + ((ta.y - cy) * (t.y - cy))) / (((t.x - cx) ** 2) + ((t.y - cy) ** 2)))),
			hit: click ? click.hit : 'click not registered',
		});
	}

	// ---- aim tool (only in servers that have it): from the target's place on screen, one call, then fire
	const tools = await client.listTools();
	if (JSON.stringify(tools).includes('* aim (')) {
		results.aim_tool = [];
		const pos = await game.settled();
		const [originX, originY] = viewOrigin;
		results.aim_tool_origin = {viewport_origin_pt: [round(originX, 0), round(originY, 0)], view_centre_px: [round((originX + (pos.vp.w / 2 / vpPerPoint)) / scale, 0), round((originY + (pos.vp.h / 2 / vpPerPoint)) / scale, 0)]};
		for (const name of Object.keys(pos.targets)) {
			// From the starting view each time, so each aim has the same distance to cover as above
			await face(home);
			const st = await game.settled();
			const t = st.targets[name];
			if (!t.on) {
				results.aim_tool.push({target: name, skipped: 'off screen'});
				continue;
			}

			const coordinate = [Math.round((originX + (t.x / vpPerPoint)) / scale), Math.round((originY + (t.y / vpPerPoint)) / scale)];
			const n0 = game.poll().length;
			const {r, ms} = await call({action: 'aim', coordinate, button: 'left'});
			await game.settled();
			const click = game.clicks(n0)[0];
			results.aim_tool.push({
				target: name, coordinate, result: JSON.parse(r.content.find((c) => c.type === 'text').text), call_ms: round(ms, 0), hit: click ? click.hit : 'no click registered',
			});
		}
	}
} finally {
	results.hits = game.hits();
	await client.close();
	quitStudio();
	writeFileSync(join(out, 'probes.json'), JSON.stringify(results, null, '\t'));
}

console.log(JSON.stringify(results, null, 2));
console.error(`Saved to ${out}`);
