/*
 * Teaching the detector a new game (train_detector). The frames are collected on screen by the
 * caller; this labels them and trains, in the background, since that takes minutes:
 *
 * 1. Labels: Claude (the `claude` CLI, `claude -p`, a dozen frames a call) draws a box around every
 *    object of the classes it was told about. In a test against a game's own labels, a detector trained
 *    on such labels found packages and people as well as one trained on the true labels.
 * 2. Training: the separate trainer program (trainer/train.py, Ultralytics YOLO) in the Python named by
 *    COMPUTER_USE_MCP_TRAINER_PYTHON. It is only ever run as a program, never imported.
 */
import {spawn} from 'node:child_process';
import {
	appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export type ClassSpec = {name: string; description: string};

/** "package: a brown cardboard box; counter: the stall" (or one per line) -> classes. */
export function parseClasses(text: string): ClassSpec[] {
	const specs = text.split(/\n|;/).map((s) => s.trim()).filter(Boolean).map((s) => {
		const i = s.indexOf(':');
		const name = (i < 0 ? s : s.slice(0, i)).trim().toLowerCase().replaceAll(/\s+/g, '_');
		return {name, description: i < 0 ? '' : s.slice(i + 1).trim()};
	});
	if (specs.length === 0 || specs.some((c) => !/^[a-z]\w{0,30}$/.test(c.name))) {
		throw new Error('text: the things to learn, as "name: what it looks like" separated by ";" or new lines, e.g. "package: a brown cardboard box with tape (not the wooden crates); counter: the DROP-OFF stall"');
	}

	return specs;
}

export function labelPrompt(files: string[], classes: ClassSpec[], size: {w: number; h: number}): string {
	return `Above are frames of a game, ${size.w}x${size.h} pixels each, each after its file name: ${files.join(', ')}.
In each, find every visible object of these kinds and give its bounding box in pixels of that ${size.w}x${size.h} image (left, top, right, bottom; the whole visible part, tight). Include small far ones, ones cut off by the frame's edge, and ones so close they fill much of the frame; leave out only what you can't tell is one:
${classes.map((c) => `- ${c.name}${c.description ? `: ${c.description}` : ''}`).join('\n')}
Answer with JSON only: an object keyed by the image's file name (without folder), each an array like [{"class": "${classes[0]!.name}", "box": [600, 280, 680, 330]}]. No other text.`;
}

type Box = {class: string; box: [number, number, number, number]};

/** Claude's answer -> {file: boxes} for the known classes; frames it didn't answer for are left out. */
export function parseLabels(answer: string, files: string[], classes: string[]): Map<string, Box[]> {
	const out = new Map<string, Box[]>();
	const m = /\{[\s\S]*\}/.exec(answer);
	if (!m) {
		return out;
	}

	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(m[0]) as Record<string, unknown>;
	} catch {
		return out;
	}

	for (const f of files) {
		const base = f.split('/').pop()!;
		const v = parsed[base] ?? parsed[base.replace(/\.jpg$/, '')];
		if (!Array.isArray(v)) {
			continue;
		}

		out.set(base, v.filter((b): b is Box => typeof b === 'object' && b !== null && classes.includes((b as Box).class)
			&& Array.isArray((b as Box).box) && (b as Box).box.length === 4 && (b as Box).box.every((n) => typeof n === 'number')));
	}

	return out;
}

export type TrainJob = {
	name: string;
	dir: string;
	classes: string[];
	phase: 'labelling' | 'training' | 'done' | 'failed';
	frames: number;
	labelled: number;
	boxes: number;
	cost_usd: number;
	epoch?: number | undefined;
	epochs: number;
	map50?: number | undefined;
	/** Per class, on the held-out frames, and how many boxes of each it learned from. */
	map50_by_class?: Record<string, number>;
	boxes_by_class?: Record<string, number>;
	model?: string | undefined;
	error?: string;
	started: number;
	finished?: number;
};

/** Where trainer/train.py is: beside dist/ in the package, or in the repo. */
export function trainerScript(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	for (const p of [join(here, '..', '..', 'trainer', 'train.py'), join(here, '..', 'trainer', 'train.py')]) {
		if (existsSync(p)) {
			return p;
		}
	}

	throw new Error('trainer/train.py not found beside the server');
}

type Run = (cmd: string, args: string[], opts: {cwd: string; input?: string; onLine?: (line: string) => void}) => Promise<{code: number; out: string; err: string}>;

const run: Run = async (cmd, args, {cwd, input, onLine}) => new Promise((resolve) => {
	// Not inside this session's Claude Code: a nested CLI started from it would think it is
	const env = {...process.env};
	delete env.CLAUDECODE;
	delete env.CLAUDE_CODE_ENTRYPOINT;
	const child = spawn(cmd, args, {cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']});
	if (input !== undefined) {
		child.stdin!.on('error', () => undefined);
		child.stdin!.end(input);
	}

	let out = '';
	let err = '';
	let partial = '';
	child.stdout!.on('data', (d: Buffer) => {
		out += d.toString();
		partial += d.toString();
		const lines = partial.split('\n');
		partial = lines.pop()!;
		for (const l of lines) {
			onLine?.(l);
		}
	});
	child.stderr!.on('data', (d: Buffer) => {
		err = (err + d.toString()).slice(-4000);
	});
	child.on('error', (e) => {
		resolve({code: -1, out, err: String(e)});
	});
	child.on('close', (code) => {
		resolve({code: code ?? -1, out, err});
	});
});

/**
 * Label `files` (in job.dir/frames) and train. Updates `job` as it goes; never throws (a failure is
 * job.phase 'failed' with job.error).
 */
export async function labelAndTrain(job: TrainJob, files: string[], specs: ClassSpec[], size: {w: number; h: number}, opts: {
	python: string;
	claude?: string;
	model?: string | undefined;
	batch?: number;
	parallel?: number;
	run?: Run;
}): Promise<void> {
	const exec = opts.run ?? run;
	const framesDir = join(job.dir, 'frames');
	const labelsPath = join(job.dir, 'labels.jsonl');
	if (!existsSync(labelsPath)) {
		writeFileSync(labelsPath, '');
	}

	try {
		const batch = opts.batch ?? 12;
		const chunks: string[][] = [];
		for (let i = 0; i < files.length; i += batch) {
			chunks.push(files.slice(i, i + batch));
		}

		let failures = 0;
		const labelChunk = async (chunk: string[]) => {
			// The frames go in the message itself (one turn, no tools): reading them one by one with the Read
			// tool takes a turn each, and every turn re-sends all read so far (about 15 times the cost)
			const content = chunk.flatMap((f) => [
				{type: 'text', text: f},
				{type: 'image', source: {type: 'base64', media_type: 'image/jpeg', data: readFileSync(join(framesDir, f)).toString('base64')}},
			]);
			content.push({type: 'text', text: labelPrompt(chunk, specs, size)});
			const r = await exec(opts.claude ?? 'claude', [
				'-p',
				'--input-format',
				'stream-json',
				'--output-format',
				'stream-json',
				'--verbose',
				'--model',
				opts.model ?? 'claude-sonnet-5-5',
				'--tools',
				'',
				'--setting-sources',
				'project',
				'--no-session-persistence',
			], {cwd: framesDir, input: `${JSON.stringify({type: 'user', message: {role: 'user', content}})}\n`});
			const result = r.out.split('\n').map((l) => {
				try {
					return JSON.parse(l) as {type?: string; result?: string; total_cost_usd?: number};
				} catch {
					return {};
				}
			}).findLast((e) => e.type === 'result');
			if (!result) {
				failures += 1;
				return;
			}

			const answer = result.result ?? '';
			job.cost_usd += result.total_cost_usd ?? 0;
			for (const [image, boxes] of parseLabels(answer, chunk, job.classes)) {
				appendFileSync(labelsPath, `${JSON.stringify({image, boxes})}\n`);
				job.labelled += 1;
				job.boxes += boxes.length;
			}
		};

		// A few calls at once
		const queue = [...chunks];
		await Promise.all(Array.from({length: opts.parallel ?? 4}, async () => {
			for (let c = queue.shift(); c; c = queue.shift()) {
				// eslint-disable-next-line no-await-in-loop -- each worker labels its chunks one after another
				await labelChunk(c);
			}
		}));
		if (job.labelled < 20 && files.length > 0) {
			throw new Error(`Claude labelled only ${job.labelled} of ${files.length} frames${failures ? ` (${failures} calls failed: is the claude CLI installed and signed in?)` : ''}`);
		}

		job.phase = 'training';
		let trainerError = '';
		const r = await exec(opts.python, [
			trainerScript(), '--frames', framesDir, '--labels', labelsPath, '--classes', job.classes.join(','), '--out', job.dir, '--epochs', String(job.epochs),
		], {
			cwd: job.dir,
			onLine(line) {
				if (!line.startsWith('{')) {
					return;
				}

				try {
					const e = JSON.parse(line) as {stage: string; epoch?: number; map50?: number; model?: string; error?: string; map50_by_class?: Record<string, number>; boxes_by_class?: Record<string, number>};
					if (e.stage === 'epoch') {
						job.epoch = e.epoch;
						job.map50 = e.map50;
					} else if (e.stage === 'done') {
						job.model = e.model;
						job.map50_by_class = e.map50_by_class ?? {};
						job.boxes_by_class = e.boxes_by_class ?? {};
					} else if (e.stage === 'error') {
						trainerError = e.error ?? '';
					}
				} catch {}
			},
		});
		if (r.code !== 0 || !job.model) {
			throw new Error(`the trainer failed: ${trainerError || r.err.trim().split('\n').slice(-3).join(' ')}`);
		}

		job.phase = 'done';
	} catch (error) {
		job.phase = 'failed';
		job.error = error instanceof Error ? error.message : String(error);
	} finally {
		job.finished = Date.now();
	}
}

/**
 * The frames and labels of the last training of the same classes under `root`, copied into `dir`
 * (frames renamed p-...), so a new training builds on them. How many frames that brought.
 */
export function carryOver(root: string, dir: string, classes: string[]): number {
	const key = classes.join('-').slice(0, 40);
	const last = existsSync(root)
		? readdirSync(root).filter((d) => d.startsWith(`${key}-20`) && join(root, d) !== dir && existsSync(join(root, d, 'labels.jsonl')) && existsSync(join(root, d, 'model.onnx'))).sort().pop()
		: undefined;
	if (!last) {
		return 0;
	}

	let n = 0;
	const out: string[] = [];
	for (const line of readFileSync(join(root, last, 'labels.jsonl'), 'utf8').split('\n')) {
		if (!line.trim()) {
			continue;
		}

		const r = JSON.parse(line) as {image: string; boxes: unknown[]};
		const src = join(root, last, 'frames', r.image);
		if (!existsSync(src)) {
			continue;
		}

		const image = r.image.startsWith('p') ? r.image : `p${r.image}`;
		copyFileSync(src, join(dir, 'frames', image));
		out.push(JSON.stringify({...r, image}));
		n += 1;
	}

	writeFileSync(join(dir, 'labels.jsonl'), out.length > 0 ? `${out.join('\n')}\n` : '');
	return n;
}

/*
 * Learning as it goes: walks keep the frames where the detector lost what it was following in
 * <root>/pending (named <w>x<h>-<time>.jpg), and once enough are there, `computer-use-mcp retrain ROOT`
 * runs on its own (it outlives the session) to label them and train again on them plus all before.
 */
export const retrainAt = 24;

export function trainingName(classes: string[]): string {
	return `${classes.join('-').slice(0, 40)}-${new Date().toISOString().replaceAll(/[:.]/g, '-')}`;
}

/** The newest finished training of these classes under root (its folder), if any. */
export function latestTraining(root: string, classes: string[]): string | undefined {
	const key = classes.join('-').slice(0, 40);
	const last = existsSync(root)
		? readdirSync(root).filter((d) => d.startsWith(`${key}-20`) && existsSync(join(root, d, 'model.onnx')) && existsSync(join(root, d, 'train.json'))).sort().pop()
		: undefined;
	return last && join(root, last);
}

/** The kept frames of the size most of them have (one labelling batch is one size). */
export function pendingFrames(root: string): {files: string[]; w: number; h: number} {
	const dir = join(root, 'pending');
	const bySize = new Map<string, string[]>();
	for (const f of existsSync(dir) ? readdirSync(dir) : []) {
		const m = /^(\d+x\d+)-.*\.jpg$/.exec(f);
		if (m) {
			bySize.set(m[1]!, [...(bySize.get(m[1]!) ?? []), f]);
		}
	}

	const [size, files] = [...bySize.entries()].sort((a, b) => b[1].length - a[1].length)[0] ?? ['0x0', []];
	const [w, h] = size.split('x').map(Number) as [number, number];
	return {files, w, h};
}

/** A retrain running for root (its process alive), so another isn't started. */
export function retraining(root: string): boolean {
	try {
		const pid = Number(readFileSync(join(root, 'retrain.lock'), 'utf8'));
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Label the kept frames and train again on them plus the last training's. The new folder, or undefined if there was nothing to do. */
export async function retrain(root: string, opts: {python: string; claude?: string; run?: Run}): Promise<TrainJob | undefined> {
	const pending = pendingFrames(root);
	if (pending.files.length < retrainAt || retraining(root)) {
		return undefined;
	}

	writeFileSync(join(root, 'retrain.lock'), String(process.pid));
	try {
		// What to teach: what the latest training of the most recent classes was taught
		const latest = readdirSync(root).filter((d) => existsSync(join(root, d, 'train.json')) && existsSync(join(root, d, 'model.onnx'))).sort((a, b) => a.slice(-24).localeCompare(b.slice(-24))).pop();
		if (!latest) {
			return undefined;
		}

		const {specs} = JSON.parse(readFileSync(join(root, latest, 'train.json'), 'utf8')) as {specs: ClassSpec[]};
		const classes = specs.map((c) => c.name);
		const dir = join(root, trainingName(classes));
		mkdirSync(join(dir, 'frames'), {recursive: true});
		writeFileSync(join(dir, 'train.json'), JSON.stringify({specs}));
		const earlier = carryOver(root, dir, classes);
		const files = pending.files.map((f) => {
			copyFileSync(join(root, 'pending', f), join(dir, 'frames', `w${f}`));
			return `w${f}`;
		});
		const job: TrainJob = {
			name: dir.split('/').pop()!, dir, classes, phase: 'labelling', frames: files.length + earlier, labelled: earlier, boxes: 0, cost_usd: 0, epochs: 15, started: Date.now(),
		};
		const save = () => {
			writeFileSync(join(dir, 'job.json'), JSON.stringify(job));
		};

		const timer = setInterval(save, 2000);
		await labelAndTrain(job, files, specs, {w: pending.w, h: pending.h}, {python: opts.python, ...(opts.claude ? {claude: opts.claude} : {}), ...(opts.run ? {run: opts.run} : {})});
		clearInterval(timer);
		save();
		if (job.phase === 'done') {
			// Used: the next retrain waits for new ones
			for (const f of pending.files) {
				rmSync(join(root, 'pending', f), {force: true});
			}
		}

		return job;
	} finally {
		rmSync(join(root, 'retrain.lock'), {force: true});
	}
}
