import {describe, expect, it} from 'vitest';
import {settleLoop} from './perceptionActions.js';

/** A fake clock and a screen that shows `frames` in turn (the last one forever), one per grab. */
function fake(frames: number[]) {
	let t = 0;
	let i = 0;
	return {
		async grab() {
			const frame = frames[Math.min(i, frames.length - 1)]!;
			i += 1;
			return new Uint8Array(100).fill(frame);
		},
		now: () => t,
		async pause(ms: number) {
			t += ms;
		},
	};
}

describe('settleLoop', () => {
	it('returns after the quiet period when nothing changes', async () => {
		const f = fake([0]);
		const r = await settleLoop(f.grab, {quietMs: 300, intervalMs: 100}, f.now, f.pause);
		expect(r).toEqual({settled: true, ms: 300, frames: 4});
	});

	it('waits for an animation to end, then for the quiet period', async () => {
		const f = fake([0, 50, 100, 150, 150]);
		const r = await settleLoop(f.grab, {quietMs: 300, intervalMs: 100}, f.now, f.pause);
		expect(r.settled).toBe(true);
		expect(r.ms).toBe(600);
	});

	it('gives up at maxMs on a screen that keeps changing', async () => {
		const f = fake(Array.from({length: 100}, (_, i) => (i % 2) * 200));
		const r = await settleLoop(f.grab, {quietMs: 300, maxMs: 1000, intervalMs: 100}, f.now, f.pause);
		expect(r).toMatchObject({settled: false, ms: 1000});
	});
});
