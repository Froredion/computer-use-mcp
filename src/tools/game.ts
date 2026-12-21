/*
 * The game actions: detect (what the local detector sees, as text), walk_to (walk a first-person
 * character to something, steering by the detector every frame) and train_detector (teach a detector
 * a new game: collect frames, have Claude label them, train it with the separate trainer program).
 */

import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {jsonResult} from '../utils/response.js';
import {helperCall} from '../utils/perceptionHelper.js';
import {configuredDetector, type Detection, type Detector} from '../utils/detector.js';
import {walkTo, reacquire, walkAdvice} from '../utils/walk.js';
import {gameKey, turn} from '../utils/gameInput.js';
import {moveRelative} from '../utils/pointer.js';

type Rect = {x: number; y: number; w: number; h: number};

export type GameArgs = {
	text?: string | undefined;
	/** Logical screen point. */
	coordinate?: [number, number] | undefined;
	distance?: number | undefined;
	press?: string | undefined;
	duration?: number | undefined;
	timeout?: number | undefined;
};

export type GameContext = {
	/** Screenshot pixels per logical point. */
	scale: number;
	screen: {width: number; height: number};
	/** The game's view if aim or walk_to already found it. */
	knownView: Rect | undefined;
	/** The game's view, found by turning a little if not known yet. */
	view: () => Promise<Rect>;
};

const sleepMs = async (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, ms);
});

/** Mouse counts per view point as walk_to last measured it, so the next walk starts with it. */
let walkGain: number | undefined;

async function requireDetector(): Promise<Detector> {
	const det = await configuredDetector();
	if (!det) {
		throw new Error('No detector configured: set COMPUTER_USE_MCP_DETECTOR to a .onnx model (with its .json beside it)');
	}

	return det;
}

/** Run the detector on a region of the screen (logical points); boxes come back in the region's points. */
/** Where the frame stream's frames are handed over (a file is cheaper than base64 in JSON). */
const streamFile = join(tmpdir(), `computer-use-mcp-frame-${process.pid}.rgb`);

/**
 * Start a running capture of `region` scaled for the detector (macOS), for a loop that looks many
 * times a second: each look then takes about a millisecond instead of tens. False if unavailable
 * (other systems, or COMPUTER_USE_MCP_STREAM=0), when looks capture one frame at a time.
 */
async function startStream(det: Detector, region: {x: number; y: number; w: number; h: number}): Promise<boolean> {
	if (process.platform !== 'darwin' || process.env.COMPUTER_USE_MCP_STREAM === '0') {
		return false;
	}

	try {
		await helperCall('stream_start', {...region, maxw: Math.min(Math.round(region.w * 2), det.info.input[1])});
		return true;
	} catch {
		return false;
	}
}

async function stopStream(): Promise<void> {
	await helperCall('stream_stop', {}).catch(() => undefined);
}

async function detectIn(det: Detector, region: {x: number; y: number; w: number; h: number}, threshold = 0.35, stream = false): Promise<{dets: Detection[]; ms: number}> {
	let t: {w: number; h: number};
	let data: Uint8Array;
	if (stream) {
		// The first frame to arrive after now: never the screen from before the last action
		t = await helperCall<{w: number; h: number}>('stream_frame', {path: streamFile, after_ms: Date.now()});
		data = new Uint8Array(readFileSync(streamFile));
	} else {
		// The model's input width is enough: more pixels only cost capture time
		const maxw = Math.min(Math.round(region.w * 2), det.info.input[1]);
		const shot = await helperCall<{w: number; h: number; rgb: string}>('thumb', {...region, maxw, rgb: true});
		t = shot;
		data = new Uint8Array(Buffer.from(shot.rgb, 'base64'));
	}

	const t0 = performance.now();
	// COMPUTER_USE_MCP_WALK_FRAMES=dir: keep every frame looked at (PPM), for debugging what the detector saw
	const framesDir = process.env.COMPUTER_USE_MCP_WALK_FRAMES;
	if (framesDir) {
		writeFileSync(`${framesDir}/${Date.now()}.ppm`, Buffer.concat([Buffer.from(`P6 ${t.w} ${t.h} 255\n`), Buffer.from(data)]));
	}

	const found = await det.detect({w: t.w, h: t.h, data}, {threshold});
	const k = region.w / t.w;
	return {
		dets: found.map((d) => ({
			...d, x: d.x * k, y: d.y * k, w: d.w * k, h: d.h * k,
		})),
		ms: performance.now() - t0,
	};
}

async function detect(ctx: GameContext): Promise<CallToolResult> {
	const det = await requireDetector();
	// The game's view if aim or walk_to found it, else the whole screen (distances are then rougher)
	const region = ctx.knownView ?? {
		x: 0, y: 0, w: ctx.screen.width, h: ctx.screen.height,
	};
	const t0 = performance.now();
	const {dets, ms} = await detectIn(det, region);
	const toShot = (v: number) => Math.round(v / ctx.scale);
	return jsonResult({
		region: ctx.knownView ? 'game view' : 'whole screen',
		objects: dets.map((d) => ({
			class: d.cls,
			score: Math.round(d.score * 100) / 100,
			box: [toShot(region.x + d.x), toShot(region.y + d.y), toShot(d.w), toShot(d.h)],
			centre: [toShot(region.x + d.x + (d.w / 2)), toShot(region.y + d.y + (d.h / 2))],
			...(det.distance(d, region.h, region.w) === undefined ? {} : {distance: Math.round(det.distance(d, region.h, region.w)! * 10) / 10}),
		})),
		ms: {detect: Math.round(ms), total: Math.round(performance.now() - t0)},
	});
}

async function walk(args: GameArgs, ctx: GameContext): Promise<CallToolResult> {
	const {text, coordinate, distance, press, duration, timeout} = args;
	const det = await requireDetector();
	if (!text) {
		throw new Error(`text required for walk_to: what to walk to, one of ${det.info.classes.join(', ')}`);
	}

	if (!det.info.classes.includes(text)) {
		throw new Error(`The detector doesn't know "${text}"; it knows ${det.info.classes.join(', ')}`);
	}

	// A game that has just captured the mouse turns once on its first event (see aim): send it now
	await moveRelative(0, 0, {fast: true});
	await sleepMs(120);
	const view = await ctx.view();
	const near = coordinate ? {x: coordinate[0] - view.x, y: coordinate[1] - view.y} : undefined;
	// COMPUTER_USE_MCP_WALK_TRACE=file.jsonl: every frame the loop saw, for debugging a walk
	const traceFile = process.env.COMPUTER_USE_MCP_WALK_TRACE;
	const walkId = Date.now();
	const streaming = await startStream(det, view);
	try {
		const r = await walkTo({
			// Down to 0.3, to follow a far target through frames where it scores low; a new target is only
			// chosen at 0.5 and up (a game's own pointer or crosshair can look a little like something)
			look: async () => (await detectIn(det, view, 0.3, streaming)).dets,
			trace: traceFile
				? (f) => {
					appendFileSync(traceFile, `${JSON.stringify({walk: walkId, cls: text, ...f})}\n`);
				}
				: undefined,
			distance: (d) => det.distance(d, view.h, view.w),
			turn,
			key: gameKey,
			sleep: sleepMs,
			now: () => performance.now(),
		}, {
			cls: text, view: {w: view.w, h: view.h}, near, toward: Boolean(near), towardMs: (duration ?? 5) * 1000, stopAt: distance ?? 5, gain: walkGain, timeoutMs: (timeout ?? 30) * 1000, pickScore: 0.5,
		});
			// Kept for the next walk only if it's a plausible rate (counts per point), and dropped if unmeasurable
		const plausible = r.gain !== undefined && Math.abs(r.gain) >= 0.01 && Math.abs(r.gain) <= 2;
		walkGain = r.reason?.includes('measure how far') ? undefined : (plausible ? r.gain : walkGain);
		// On arrival, press the key (to interact) and say whether the object is still there after
		let pressed: Record<string, unknown> | undefined;
		if (r.ok && press && r.box) {
			// Text before the press, to tell what it brought up ("Delivered!"); if the thing is still there and
			// nothing appeared, once more after a moment (a game may not take the key the moment it stops)
			const readText = async () => {
				try {
					const o = await helperCall<{lines: {text: string}[]}>('ocr', {...view, fast: true});
					return o.lines.map((l) => l.text.trim()).filter(Boolean);
				} catch {
					return [];
				}
			};

			const before = new Set(await readText());
			const pressOnce = async () => {
				await gameKey(press, true);
				await sleepMs(60);
				await gameKey(press, false);
				await sleepMs(350);
				return reacquire((await detectIn(det, view, 0.35, streaming)).dets, text, r.box!);
			};

			let still = await pressOnce();
			let appeared = (await readText()).filter((t) => !before.has(t));
			const presses = still && appeared.length === 0 ? 2 : 1;
			if (presses === 2) {
				await sleepMs(300);
				still = await pressOnce();
				appeared = (await readText()).filter((t) => !before.has(t));
			}

			pressed = {
				key: press,
				times: presses,
				[`${text}_gone`]: !still,
				...(appeared.length > 0 ? {new_text: appeared.slice(0, 6)} : {}),
				...(still && appeared.length === 0 ? {note: `the ${text} is still there and no new text appeared: fine for a fixed thing (a counter, a door) if the game shows its effect elsewhere; for something to pick up, the press didn't take (try again closer)`} : {}),
			};
		}

		const toShot = (v: number) => Math.round(v / ctx.scale);
		// Short of it: what's in view now, and what to do next, so the next call needn't be a screenshot
		const seen = r.ok ? [] : (await detectIn(det, view, 0.5, streaming)).dets.sort((p, q) => (q.w * q.h) - (p.w * p.h)).slice(0, 6);
		const failed = {
			in_view: seen.map((d) => `${d.cls} at (${toShot(view.x + d.x + (d.w / 2))}, ${toShot(view.y + d.y + (d.h / 2))}), ~${Math.round(det.distance(d, view.h, view.w) ?? 0)} away`),
			next: walkAdvice(r.reason, text, seen.some((d) => d.cls === text)),
		};
		return jsonResult({
			ok: r.ok,
			...(r.reason ? {error: r.reason} : {}),
			...(r.ok ? {} : failed),
			...(r.distance === undefined ? {} : {distance: r.distance}),
			...(r.box ? {box: [toShot(view.x + r.box.x), toShot(view.y + r.box.y), toShot(r.box.w), toShot(r.box.h)]} : {}),
			...(pressed ? {pressed} : {}),
			seconds: Math.round(r.ms / 100) / 10,
			frames: r.frames,
			...(r.sidesteps ? {sidesteps: r.sidesteps} : {}),
			...(r.searched_turns ? {searched_turns: r.searched_turns} : {}),
		});
	} finally {
		if (streaming) {
			await stopStream();
		}
	}
}

export async function gameAction(action: 'detect' | 'walk_to' | 'train_detector', args: GameArgs, ctx: GameContext): Promise<CallToolResult> {
	if (action === 'detect') {
		return detect(ctx);
	}

	if (action === 'walk_to') {
		return walk(args, ctx);
	}

	throw new Error('train_detector is not available yet');
}
