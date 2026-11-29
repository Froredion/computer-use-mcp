import {describe, it, expect} from 'vitest';
import {dragPath, relativeSteps} from './pointer.js';

describe('dragPath', () => {
	it('ends exactly on the target and moves in many small steps', () => {
		const path = dragPath({x: 100, y: 100}, {x: 700, y: 300});
		expect(path.at(-1)).toEqual({x: 700, y: 300});
		expect(path.length).toBeGreaterThanOrEqual(10);
		let previous = {x: 100, y: 100};
		for (const p of path) {
			expect(Math.hypot(p.x - previous.x, p.y - previous.y)).toBeLessThan(40);
			previous = p;
		}
	});

	it('still moves in steps for short drags, so drag thresholds are crossed over several frames', () => {
		expect(dragPath({x: 0, y: 0}, {x: 5, y: 0}).length).toBe(10);
	});
});

describe('relativeSteps', () => {
	it('sums exactly to the requested offset', () => {
		for (const [dx, dy] of [[300, 0], [-123, 47], [7, -3], [0, 0]] as const) {
			const steps = relativeSteps(dx, dy);
			expect(steps.reduce((s, d) => s + d.x, 0)).toBe(dx);
			expect(steps.reduce((s, d) => s + d.y, 0)).toBe(dy);
		}
	});
});
