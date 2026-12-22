import {
	existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	carryOver, labelAndTrain, labelPrompt, latestTraining, parseClasses, parseLabels, pendingFrames, retrain, type TrainJob,
} from './selfTrain.js';

describe('parseClasses', () => {
	it('reads "name: description" separated by ; or new lines', () => {
		expect(parseClasses('package: a brown cardboard box; Drop Counter: the stall\nperson')).toEqual([
			{name: 'package', description: 'a brown cardboard box'},
			{name: 'drop_counter', description: 'the stall'},
			{name: 'person', description: ''},
		]);
	});

	it('refuses what cannot be a class name', () => {
		expect(() => parseClasses('  ')).toThrow(/the things to learn/);
		expect(() => parseClasses('3d box: a box')).toThrow(/the things to learn/);
	});
});

describe('parseLabels', () => {
	it('takes boxes of known classes for the frames asked about, from an answer with text around it', () => {
		const answer = 'Here:\n```json\n{"f-0001.jpg": [{"class": "package", "box": [1, 2, 30, 40]}, {"class": "tree", "box": [0, 0, 5, 5]}, {"class": "package", "box": [1, 2]}], "f-0002": [], "other.jpg": [{"class": "package", "box": [0, 0, 9, 9]}]}\n```';
		const m = parseLabels(answer, ['f-0001.jpg', 'f-0002.jpg', 'f-0003.jpg'], ['package']);
		expect([...m.entries()]).toEqual([['f-0001.jpg', [{class: 'package', box: [1, 2, 30, 40]}]], ['f-0002.jpg', []]]);
	});

	it('returns nothing for an answer that is not JSON', () => {
		expect(parseLabels('sorry, I cannot see images', ['f.jpg'], ['package']).size).toBe(0);
	});
});

describe('labelAndTrain', () => {
	const files = Array.from({length: 30}, (_, i) => `f-${String(i).padStart(4, '0')}.jpg`);
	const specs = parseClasses('package: a box');
	const newJob = (): TrainJob => {
		const dir = mkdtempSync(join(tmpdir(), 'selftrain-'));
		mkdirSync(join(dir, 'frames'));
		for (const f of files) {
			writeFileSync(join(dir, 'frames', f), 'jpg');
		}

		return {
			name: 'x', dir, classes: ['package'], phase: 'labelling', frames: files.length, labelled: 0, boxes: 0, cost_usd: 0, epochs: 15, started: Date.now(),
		};
	};

	it('labels in batches, then trains, following the trainer\'s progress lines', async () => {
		const job = newJob();
		const calls: string[] = [];
		await labelAndTrain(job, files, specs, {w: 1280, h: 590}, {
			python: 'py',
			async run(cmd, _args, {input, onLine}) {
				calls.push(cmd);
				if (cmd === 'claude') {
					const asked = files.filter((f) => input!.includes(`"text":"${f}"`));
					const result = JSON.stringify(Object.fromEntries(asked.map((f) => [f, [{class: 'package', box: [0, 0, 10, 10]}]])));
					return {code: 0, out: `{"type":"system"}\n${JSON.stringify({type: 'result', result, total_cost_usd: 0.1})}\n`, err: ''};
				}

				onLine?.('Ultralytics noise');
				onLine?.('{"stage": "epoch", "epoch": 3, "epochs": 15, "map50": 0.5}');
				// JSON.stringify, as the trainer's json.dumps does: a Windows path's backslashes must be escaped.
				onLine?.(JSON.stringify({stage: 'done', model: `${job.dir}/model.onnx`}));
				return {code: 0, out: '', err: ''};
			},
		});
		expect(job.phase).toBe('done');
		expect(calls.filter((c) => c === 'claude')).toHaveLength(3);
		expect(job).toMatchObject({
			labelled: 30, boxes: 30, epoch: 3, map50: 0.5, model: `${job.dir}/model.onnx`,
		});
		expect(job.cost_usd).toBeCloseTo(0.3);
		expect(readFileSync(join(job.dir, 'labels.jsonl'), 'utf8').trim().split('\n')).toHaveLength(30);
	});

	it('fails with the reason when Claude labels too little', async () => {
		const job = newJob();
		await labelAndTrain(job, files, specs, {w: 1280, h: 590}, {
			python: 'py',
			run: async () => ({code: 1, out: '', err: 'not signed in'}),
		});
		expect(job.phase).toBe('failed');
		expect(job.error).toMatch(/labelled only 0 of 30 frames \(3 calls failed/);
	});

	it('says why the trainer failed', async () => {
		const job = newJob();
		await labelAndTrain(job, files, specs, {w: 1280, h: 590}, {
			python: 'py',
			async run(cmd, _args, {input, onLine}) {
				if (cmd === 'claude') {
					const asked = files.filter((f) => input!.includes(`"text":"${f}"`));
					return {code: 0, out: JSON.stringify({type: 'result', result: JSON.stringify(Object.fromEntries(asked.map((f) => [f, []])))}), err: ''};
				}

				onLine?.('{"stage": "error", "error": "No module named ultralytics"}');
				return {code: 2, out: '', err: ''};
			},
		});
		expect(job.phase).toBe('failed');
		expect(job.error).toMatch(/No module named ultralytics/);
	});

	it('asks for every class with its description', () => {
		expect(labelPrompt(['a.jpg'], parseClasses('package: a box; counter'), {w: 10, h: 5})).toMatch(/- package: a box\n- counter\n/);
	});
});

describe('carryOver', () => {
	it('brings the frames and labels of the last training of the same classes', () => {
		const root = mkdtempSync(join(tmpdir(), 'carry-'));
		for (const [name, image] of [['package-counter-2026-01-01T00', 'f-0001.jpg'], ['package-counter-2026-01-02T00', 'f-0007.jpg'], ['package-2026-01-03T00', 'f-0009.jpg']] as const) {
			mkdirSync(join(root, name, 'frames'), {recursive: true});
			writeFileSync(join(root, name, 'frames', image), 'jpg');
			writeFileSync(join(root, name, 'labels.jsonl'), `${JSON.stringify({image, boxes: [{class: 'package', box: [0, 0, 1, 1]}]})}\n`);
			writeFileSync(join(root, name, 'model.onnx'), 'onnx');
		}

		// A later training that never finished (no model) is passed over
		mkdirSync(join(root, 'package-counter-2026-01-03T00', 'frames'), {recursive: true});
		writeFileSync(join(root, 'package-counter-2026-01-03T00', 'labels.jsonl'), '');

		const dir = join(root, 'package-counter-2026-01-04T00');
		mkdirSync(join(dir, 'frames'), {recursive: true});
		expect(carryOver(root, dir, ['package', 'counter'])).toBe(1);
		expect(readFileSync(join(dir, 'frames', 'pf-0007.jpg'), 'utf8')).toBe('jpg');
		expect(JSON.parse(readFileSync(join(dir, 'labels.jsonl'), 'utf8'))).toMatchObject({image: 'pf-0007.jpg'});
	});
});

describe('retrain', () => {
	it('labels the kept frames of one size and trains on them plus the last training, then clears them', async () => {
		const root = mkdtempSync(join(tmpdir(), 'retrain-'));
		const first = join(root, 'package-2026-01-01T00-00-00-000Z');
		mkdirSync(join(first, 'frames'), {recursive: true});
		writeFileSync(join(first, 'frames', 'f-0001.jpg'), 'jpg');
		writeFileSync(join(first, 'labels.jsonl'), `${JSON.stringify({image: 'f-0001.jpg', boxes: []})}\n`);
		writeFileSync(join(first, 'model.onnx'), 'onnx');
		writeFileSync(join(first, 'train.json'), JSON.stringify({specs: [{name: 'package', description: 'a box'}]}));
		mkdirSync(join(root, 'pending'));
		for (let i = 0; i < 30; i++) {
			writeFileSync(join(root, 'pending', `960x430-${i}.jpg`), 'jpg');
		}

		writeFileSync(join(root, 'pending', '640x300-1.jpg'), 'jpg');
		expect(pendingFrames(root)).toMatchObject({w: 960, h: 430});
		let asked = '';
		const job = await retrain(root, {
			python: 'py',
			async run(cmd, _args, {input, onLine}) {
				if (cmd === 'claude') {
					asked += input!;
					const files = [...input!.matchAll(/"text":"(w960x430-\d+\.jpg)"/g)].map((m) => m[1]!);
					return {code: 0, out: `${JSON.stringify({type: 'result', result: JSON.stringify(Object.fromEntries(files.map((f) => [f, []])))})}\n`, err: ''};
				}

				const model = join(readdirSync(root).filter((d) => d.startsWith('package-')).sort().map((d) => join(root, d)).pop()!, 'model.onnx');
				writeFileSync(model, 'onnx');
				onLine?.(JSON.stringify({stage: 'done', model}));
				return {code: 0, out: '', err: ''};
			},
		});
		expect(job?.phase, job?.error).toBe('done');
		expect(job?.labelled).toBe(31);
		expect(asked).toContain('960x430 pixels');
		expect(readdirSync(root, {recursive: false})).not.toContain('retrain.lock');
		expect(readdirSync(join(root, 'pending'))).toEqual(['640x300-1.jpg']);
		expect(latestTraining(root, ['package'])).toBe(job?.dir);
		expect(existsSync(join(job!.dir, 'job.json'))).toBe(true);
		// Too few left: nothing to do
		expect(await retrain(root, {python: 'py'})).toBeUndefined();
	});
});
