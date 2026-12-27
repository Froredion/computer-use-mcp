/* eslint-disable no-await-in-loop -- game loops wait on the screen step by step */
/*
 * The game actions: detect (what the local detector sees, as text), walk_to (walk a first-person
 * character to something, steering by the detector every frame) and train_detector (teach a detector
 * a new game: collect frames, have Claude label them, train it with the separate trainer program).
 */

import {
	appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {homedir, tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {jsonResult} from '../utils/response.js';
import {helperCall} from '../utils/perceptionHelper.js';
import sharp from 'sharp';
import {
	configuredDetector, resetDetector, type Detection, type Detector,
} from '../utils/detector.js';
import {
	carryOver, labelAndTrain, latestTraining, parseClasses, pendingFrames, retraining, retrainAt, trainingName, type ClassSpec, type TrainJob,
} from '../utils/selfTrain.js';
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
		streamUsers += 1;
		return true;
	} catch {
		return false;
	}
}

/**
 * Walks using the one stream. A walk left running by a script that hit its time limit ends later and
 * stopped the stream the next walk had just started ("No frame stream running"): only the last stops it.
 */
let streamUsers = 0;

async function stopStream(): Promise<void> {
	streamUsers = Math.max(0, streamUsers - 1);
	if (streamUsers === 0) {
		await helperCall('stream_stop', {}).catch(() => undefined);
	}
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

	lastFrame = {w: t.w, h: t.h, data};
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
	switchToFinishedTraining();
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
	const switched = switchToFinishedTraining();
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
			snapshot: keepHardFrame,
		}, {
			cls: text, view: {w: view.w, h: view.h}, near, toward: Boolean(near), towardMs: (duration ?? 5) * 1000, stopAt: distance ?? 5, gain: walkGain, ...(det.info.distance?.[text] ? {} : {stopHeight: det.info.arrive?.[text] ?? 0.3}), timeoutMs: (timeout ?? 30) * 1000, pickScore: 0.5,
		});
			// Kept for the next walk only if it's a plausible rate (counts per point), and dropped if unmeasurable
		const plausible = r.gain !== undefined && Math.abs(r.gain) >= 0.01 && Math.abs(r.gain) <= 2;
		walkGain = r.reason?.includes('measure how far') ? undefined : (plausible ? r.gain : walkGain);
		// On arrival, press the key (to interact) and say whether the object is still there after
		let pressed: Record<string, unknown> | undefined;
		const guessing = !det.info.distance?.[text];
		// A self-trained model often drops a thing in the last steps (it saw few close-ups): lost right
		// ahead and low in the view, it's probably within reach. Press there, and count it reached if the
		// press brings up new text
		const lostClose = Boolean(!r.ok && press && guessing && r.box && r.reason === `lost sight of the ${text} right ahead`);
		if ((r.ok || lostClose) && press && r.box) {
			// Text before the press, to tell what it brought up ("Delivered!"); if the thing is still there and
			// nothing appeared, once more after a moment (a game may not take the key the moment it stops)
			const readText = async () => {
				try {
					const o = await helperCall<{lines: {text: string}[]}>('ocr', {...view, fast: true});
					return o.lines.map((l) => l.text.trim()).filter((t) => /[\p{L}\p{N}]{2,}/u.test(t));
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
			let presses = 1;
			// Its height (fraction of the view) where the press is made
			let arrivedAt = r.box.h / view.h;
			// A model without a distance fit only guesses when it's close enough: after a press that did
			// nothing, step a little closer and press again (as a player would)
			// A fitted model gets a third press: runs on the real screen reached a package, pressed twice
			// 0.65 s apart for nothing, then a press about 2 s later (no step) took it
			const pressLimit = lostClose ? 3 : (guessing ? 4 : 3);
			// (lost close: the detector can't say whether it's still there, so only text tells)
			const unsure = () => Boolean(still) || lostClose;
			while (unsure() && appeared.length === 0 && presses < pressLimit) {
				if (presses >= 2) {
					await gameKey('w', true);
					await sleepMs(250);
					await gameKey('w', false);
					arrivedAt = Math.max(arrivedAt, ((still ?? r.box).h * 1.2) / view.h);
				}

				// The game may not offer the press yet the moment the walk stops: give it longer each time
				await sleepMs(guessing ? 300 : 300 + (presses * 400));
				still = await pressOnce();
				presses += 1;
				appeared = (await readText()).filter((t) => !before.has(t));
			}

			if (lostClose) {
				r.ok = appeared.length > 0;
				if (r.ok) {
					delete r.reason;
				}
			}

			pressed = {
				...(lostClose ? {after_losing_sight: true} : {}),
				key: press,
				times: presses,
				[`${text}_gone`]: !still,
				...(appeared.length > 0 ? {new_text: appeared.slice(0, 6)} : {}),
				// Said outright: runs took a screenshot to check a press that had worked (the game's message OCR'd as "Delivereo")
				...(!still || appeared.length > 0 ? {took: `yes: ${still ? 'the game showed new text' : `the ${text} is gone`}, so the press worked; no need to look (the text is read from the screen and may be misspelt)`} : {}),
				...(still && appeared.length === 0 ? {note: `the ${text} is still there and no new text appeared: fine for a fixed thing (a counter, a door) if the game shows its effect elsewhere; for something to pick up, the press didn't take (try again closer)`} : {}),
			};
			// A self-trained model has no distance fit: learn how big the thing looks when a press works there
			if (guessing && (!lostClose || r.ok)) {
				// Worked: that size; didn't: closer than this next time
				learnArrival(det, text, !still || appeared.length > 0 ? arrivedAt : Math.min(0.9, arrivedAt * 1.3));
			}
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
			...(switched ? {detector: switched} : {}),
		});
	} finally {
		if (streaming) {
			await stopStream();
		}

		startRetraining();
	}
}

/** Keep the box height (fraction of the view) at which a press worked, in the model's .json, for the next walks. */
function learnArrival(det: Detector, cls: string, h: number): void {
	const prev = det.info.arrive?.[cls];
	det.info.arrive = {...det.info.arrive, [cls]: Math.round((prev === undefined ? h : (prev * 0.7) + (h * 0.3)) * 1000) / 1000};
	const path = process.env.COMPUTER_USE_MCP_DETECTOR?.replace(/\.onnx$/i, '.json');
	if (path) {
		try {
			writeFileSync(path, JSON.stringify(det.info, undefined, 1));
		} catch {}
	}
}

let job: TrainJob | undefined;

/*
 * Learning as it goes (see selfTrain.ts). A model trained here (its folder has train.json: what it
 * was taught) keeps the frames where a walk lost what it was following, the close-ups and angles it
 * saw too few of. Once enough are kept, a retrain runs on its own, and the next walk or detect
 * switches to the model it makes, in this session or a later one. Opt-in (COMPUTER_USE_MCP_LEARN=1): it
 * spends labelling in the background, and six sessions of it didn't yet score better on true labels.
 */
let lastFrame: {w: number; h: number; data: Uint8Array} | undefined;
let lastKept = 0;

/** Where the current model was trained (its trainings' root), if here and learning is on. */
function learningRoot(): string | undefined {
	const model = process.env.COMPUTER_USE_MCP_DETECTOR;
	if (!model || !process.env.COMPUTER_USE_MCP_TRAINER_PYTHON || process.env.COMPUTER_USE_MCP_LEARN !== '1' || !existsSync(join(dirname(model), 'train.json'))) {
		return undefined;
	}

	return dirname(dirname(model));
}

function keepHardFrame(): void {
	const f = lastFrame;
	const root = learningRoot();
	if (!f || !root || Date.now() - lastKept < 400) {
		return;
	}

	lastKept = Date.now();
	const dir = join(root, 'pending');
	mkdirSync(dir, {recursive: true});
	if (readdirSync(dir).length >= 300) {
		return;
	}

	void sharp(Buffer.from(f.data), {raw: {width: f.w, height: f.h, channels: 3}}).jpeg({quality: 85}).toFile(join(dir, `${f.w}x${f.h}-${Date.now()}.jpg`)).catch(() => undefined);
}

/** Switch to a newer finished training than the model in use, keeping the sizes learned for arriving. Says what changed. */
function switchToFinishedTraining(): string | undefined {
	const current = process.env.COMPUTER_USE_MCP_DETECTOR;
	let newer = job?.phase === 'done' && job.model && current !== job.model ? job.model : undefined;
	const root = learningRoot();
	if (!newer && root && current) {
		const classes = (JSON.parse(readFileSync(join(dirname(current), 'train.json'), 'utf8')) as {specs: ClassSpec[]}).specs.map((c) => c.name);
		const latest = latestTraining(root, classes);
		if (latest && latest.slice(-24) > dirname(current).slice(-24)) {
			newer = join(latest, 'model.onnx');
		}
	}

	if (!newer) {
		return undefined;
	}

	const old = current?.replace(/\.onnx$/i, '.json');
	const fresh = newer.replace(/\.onnx$/i, '.json');
	try {
		const arrive = old && existsSync(old) ? (JSON.parse(readFileSync(old, 'utf8')) as {arrive?: Record<string, number>}).arrive : undefined;
		if (arrive) {
			writeFileSync(fresh, JSON.stringify({...JSON.parse(readFileSync(fresh, 'utf8')) as object, arrive}, undefined, 1));
		}
	} catch {}

	process.env.COMPUTER_USE_MCP_DETECTOR = newer;
	resetDetector();
	return `switched to a detector retrained with the frames walks lost things in (${dirname(newer).split('/').pop()})`;
}

/** Enough frames kept from walks: start a retrain, as its own process (it outlives this session). */
function startRetraining(): void {
	const root = learningRoot();
	if (!root || pendingFrames(root).files.length < retrainAt || retraining(root) || (job && (job.phase === 'labelling' || job.phase === 'training'))) {
		return;
	}

	try {
		const child = spawn(process.execPath, [fileURLToPath(new URL('../main.js', import.meta.url)), 'retrain', root], {detached: true, stdio: 'ignore', env: process.env});
		child.on('error', () => undefined);
		child.unref();
	} catch {}
}

/** Turn, walk and step aside around the game, saving a frame of its view after each move. */
async function collectFrames(view: Rect, dir: string, seconds: number): Promise<{files: string[]; size: {w: number; h: number}}> {
	const files: string[] = [];
	let size = {w: 0, h: 0};
	const end = Date.now() + (seconds * 1000);
	// About a quarter of the view a turn, if walk_to has measured the turn rate; else a modest step
	const step = walkGain ? Math.round(view.w * 0.25 * walkGain) : 90;
	const hold = async (key: string, ms: number) => {
		await gameKey(key, true);
		await sleepMs(ms);
		await gameKey(key, false);
	};

	try {
		for (let i = 0; Date.now() < end; i++) {
			await sleepMs(160);
			const t = await helperCall<{w: number; h: number; rgb: string}>('thumb', {...view, maxw: 1280, rgb: true});
			size = {w: t.w, h: t.h};
			const file = `f-${String(i).padStart(4, '0')}.jpg`;
			await sharp(Buffer.from(t.rgb, 'base64'), {raw: {width: t.w, height: t.h, channels: 3}}).jpeg({quality: 85}).toFile(join(dir, file));
			files.push(file);
			// Mostly turning, with a walk every few frames, to see things from many places
			const move = i % 8;
			await (move === 7 ? hold('w', 2500) : (move === 3 ? hold(i % 16 < 8 ? 'a' : 'd', 600) : turn(step, 0)));
		}
	} finally {
		for (const k of ['w', 'a', 'd']) {
			await gameKey(k, false);
		}
	}

	return {files, size};
}

function jobStatus(j: TrainJob): Record<string, unknown> {
	return {
		phase: j.phase,
		classes: j.classes,
		frames: j.frames,
		labelled: j.labelled,
		boxes: j.boxes,
		label_cost_usd: Math.round(j.cost_usd * 100) / 100,
		...(j.epoch === undefined ? {} : {epoch: `${Math.min(j.epoch, j.epochs)}/${j.epochs}`, map50: j.map50}),
		...(j.map50_by_class ? {map50_by_class: j.map50_by_class} : {}),
		...(j.model ? {model: j.model} : {}),
		...(j.error ? {error: j.error} : {}),
		minutes: Math.round(((j.finished ?? Date.now()) - j.started) / 6000) / 10,
	};
}

async function trainDetector(args: GameArgs, ctx: GameContext): Promise<CallToolResult> {
	// Without text: how the training is going (waiting up to timeout s for it to finish)
	if (!args.text) {
		if (!job) {
			throw new Error('No training has been started: call train_detector with text (the things to learn)');
		}

		const until = Date.now() + ((args.timeout ?? 0) * 1000);
		while ((job.phase === 'labelling' || job.phase === 'training') && Date.now() < until) {
			await sleepMs(2000);
		}

		// Use it from now on
		switchToFinishedTraining();

		// Weak: scored low on the held-out frames, or learned from too few boxes to know it elsewhere (a class missing from them goes by its boxes alone)
		const weak = job.classes.filter((k) => (job!.map50_by_class?.[k] ?? 1) < 0.7 || (job!.boxes_by_class?.[k] ?? 0) < 100);
		return jsonResult({
			...jobStatus(job),
			...(job.phase === 'done' && weak.length > 0 ? {weak: `${weak.join(', ')} came out weak (few examples: ${weak.map((k) => `${k} ${job!.boxes_by_class?.[k] ?? 0} boxes`).join(', ')}). Walks to them will often lose sight of them. Do this before the job, it pays back in walks that work: go where they're in view (walk to them, or turn to face them), then call train_detector again with the same text (duration 60): it adds the new frames to these and trains again, a few minutes`} : {}),
			...(job.phase === 'done' ? {next: `detect and walk_to now use it (classes: ${job.classes.join(', ')}). It knows no distances yet: walk_to stops when the thing is about a third of the view tall, and learns the right size from each press that works`} : {}),
			...(job.phase === 'labelling' || job.phase === 'training' ? {next: 'still going: call train_detector again (timeout up to 120 s waits for it), or carry on with other work meanwhile'} : {}),
		});
	}

	const python = process.env.COMPUTER_USE_MCP_TRAINER_PYTHON;
	if (!python) {
		throw new Error('train_detector needs COMPUTER_USE_MCP_TRAINER_PYTHON: a Python with ultralytics (see trainer/README.md)');
	}

	if (job && (job.phase === 'labelling' || job.phase === 'training')) {
		throw new Error('A training is already running: call train_detector without text to see how it is going');
	}

	const specs = parseClasses(args.text);
	const root = process.env.COMPUTER_USE_MCP_TRAIN_DIR ?? join(homedir(), '.computer-use-mcp', 'detectors');
	const dir = join(root, trainingName(specs.map((c) => c.name)));
	mkdirSync(join(dir, 'frames'), {recursive: true});
	writeFileSync(join(dir, 'train.json'), JSON.stringify({specs}));
	// Builds on the last training of the same things: its frames and labels come along
	const earlier = carryOver(root, dir, specs.map((c) => c.name));
	const view = await ctx.view();
	const {files, size} = await collectFrames(view, join(dir, 'frames'), Math.min(300, Math.max(20, args.duration ?? 120)));
	job = {
		name: dir.split('/').pop()!, dir, classes: specs.map((c) => c.name), phase: 'labelling', frames: files.length + earlier, labelled: earlier, boxes: 0, cost_usd: 0, epochs: 15, started: Date.now(),
	};
	// In the background: labelling and training take minutes, and need no screen
	void labelAndTrain(job, files, specs, size, {python, ...(process.env.COMPUTER_USE_MCP_CLAUDE ? {claude: process.env.COMPUTER_USE_MCP_CLAUDE} : {})});
	return jsonResult({
		...jobStatus(job),
		dir,
		next: `collected ${files.length} frames of the game${earlier ? ` (plus ${earlier} from the last training of these)` : ''}; Claude is labelling them and the trainer then trains on them, about ${Math.ceil(files.length / 40) + 4} minutes in all, in the background. Call train_detector without text to see how it is going (timeout: seconds to wait for it); detect and walk_to use the new model once it says done`,
	});
}

export async function gameAction(action: 'detect' | 'walk_to' | 'train_detector', args: GameArgs, ctx: GameContext): Promise<CallToolResult> {
	if (action === 'detect') {
		return detect(ctx);
	}

	if (action === 'walk_to') {
		return walk(args, ctx);
	}

	return trainDetector(args, ctx);
}
