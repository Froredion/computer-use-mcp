// DS=dataset node run.mjs OUT "description of the counter": label a true-labelled dataset's val frames with the built server's labeller (score with score.py)
/* eslint-disable camelcase -- the job record's own field names */
import {
	mkdirSync, readdirSync, copyFileSync, existsSync,
} from 'node:fs';
import {join} from 'node:path';
const {labelAndTrain, parseClasses} = await import('../../../../dist/utils/selfTrain.js');
const [out, counter] = process.argv.slice(2);
const src = join(process.env.DS ?? 'dsA-truth', 'images', 'val');
mkdirSync(join(out, 'frames'), {recursive: true});
const files = readdirSync(src).filter((f) => f.endsWith('.jpg')).sort();
for (const f of files) {
	if (!existsSync(join(out, 'frames', f))) {
		copyFileSync(join(src, f), join(out, 'frames', f));
	}
}

const specs = parseClasses(`package: a brown cardboard box with tape, not the wooden crates; counter: ${counter}; person: a villager character`);
const job = {
	name: 'x', dir: out, classes: specs.map((c) => c.name), phase: 'labelling', frames: files.length, labelled: 0, boxes: 0, cost_usd: 0, epochs: 1, started: Date.now(),
};
await labelAndTrain(job, files, specs, {w: 1280, h: 590}, {python: '/usr/bin/false'});
console.log(job.labelled, job.boxes, job.cost_usd.toFixed(2), job.error);
