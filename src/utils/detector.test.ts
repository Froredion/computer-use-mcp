import {describe, expect, it} from 'vitest';
import {decode} from './detector.js';

describe('decode', () => {
	it('reads a YOLO head (channel-major) and keeps the best of overlapping boxes', () => {
		// 3 anchors, 2 classes: rows cx, cy, w, h, score0, score1
		const data = new Float32Array([
			100,
			102,
			300,
			100,
			100,
			50,
			20,
			20,
			10,
			40,
			40,
			10,
			0.9,
			0.6,
			0.1,
			0.1,
			0.1,
			0.8,
		]);
		const d = decode(data, [1, 6, 3], ['person', 'package'], 0.5, 0.5);
		expect(d.map((x) => [x.cls, x.x, x.y])).toEqual([['person', 90, 80], ['package', 295, 45]]);
	});
});
