import {describe, it, expect} from 'vitest';
import sharp from 'sharp';
import {
	drawCrosshair, encodeScreenshot, grabWith, nutRetryMs,
} from './screenshot.js';

const red = (rgb: Buffer, w: number, x: number, y: number) => {
	const i = ((y * w) + x) * 3;
	return rgb[i] === 255 && rgb[i + 1] === 0 && rgb[i + 2] === 0;
};

describe('drawCrosshair', () => {
	it('draws a 41 px cross, 3 px thick, clipped at the edges', () => {
		const w = 60;
		const h = 50;
		const rgb = Buffer.alloc(w * h * 3);
		drawCrosshair(rgb, w, h, 5, 25);
		expect(red(rgb, w, 5, 25)).toBe(true);
		expect(red(rgb, w, 25, 25)).toBe(true);
		expect(red(rgb, w, 26, 25)).toBe(false);
		expect(red(rgb, w, 0, 24)).toBe(true);
		expect(red(rgb, w, 5, 45)).toBe(true);
		expect(red(rgb, w, 6, 45)).toBe(true);
		expect(red(rgb, w, 8, 45)).toBe(false);
	});

	it('draws nothing for a cursor off the image', () => {
		const rgb = Buffer.alloc(10 * 10 * 3);
		drawCrosshair(rgb, 10, 10, -3, 4);
		expect(rgb.every((v) => v === 0)).toBe(true);
	});
});

describe('encodeScreenshot', () => {
	it('resizes RGBA to the API size as a PNG, keeping colours', async () => {
		const data = Buffer.alloc(40 * 20 * 4);
		for (let i = 0; i < data.length; i += 4) {
			data[i] = 10;
			data[i + 1] = 120;
			data[i + 2] = 230;
			data[i + 3] = 255;
		}

		const png = await encodeScreenshot({data, width: 40, height: 20}, 20, 10);
		const {data: out, info} = await sharp(png).removeAlpha().raw().toBuffer({resolveWithObject: true});
		expect([info.width, info.height, info.format]).toEqual([20, 10, 'raw']);
		// The palette quantiser may shift a channel by a step
		[10, 120, 230].forEach((v, c) => {
			expect(Math.abs(out[c]! - v)).toBeLessThanOrEqual(2);
		});
		expect((await sharp(png).metadata()).format).toBe('png');
	});
});

describe('grabWith (nut-js backoff)', () => {
	const image = (width: number) => ({data: Buffer.alloc(4), width, height: 1});
	const counting = (result: () => Promise<ReturnType<typeof image>>) => {
		const f = Object.assign(async () => {
			f.calls += 1;
			return result();
		}, {calls: 0});
		return f;
	};

	it('skips a failing nut-js until the retry time, then tries it again', async () => {
		const nut = counting(async () => Promise.reject(new Error('Failed to capture screen')));
		const fallback = counting(async () => image(2));
		const state = {skipNutUntil: 0};
		expect((await grabWith(nut, fallback, state, 1000)).width).toBe(2);
		expect(state.skipNutUntil).toBe(1000 + nutRetryMs);
		await grabWith(nut, fallback, state, 2000);
		await grabWith(nut, fallback, state, 3000);
		expect(nut.calls).toBe(1);
		expect(fallback.calls).toBe(3);
		await grabWith(nut, fallback, state, 1000 + nutRetryMs);
		expect(nut.calls).toBe(2);
	});

	it('uses nut-js while it works, and goes back to it once it recovers', async () => {
		let broken = true;
		const nut = counting(async () => (broken ? Promise.reject(new Error('no')) : image(1)));
		const fallback = counting(async () => image(2));
		const state = {skipNutUntil: 0};
		await grabWith(nut, fallback, state, 0);
		broken = false;
		expect((await grabWith(nut, fallback, state, nutRetryMs)).width).toBe(1);
		expect(state.skipNutUntil).toBe(0);
		expect((await grabWith(nut, fallback, state, nutRetryMs + 1)).width).toBe(1);
	});

	it('tries nut-js when the fallback fails during the skip, and reports both failures', async () => {
		const nut = counting(async () => image(1));
		const state = {skipNutUntil: 100};
		expect((await grabWith(nut, async () => Promise.reject(new Error('fb')), state, 50)).width).toBe(1);
		await expect(grabWith(async () => Promise.reject(new Error('nut down')), async () => Promise.reject(new Error('fb down')), {skipNutUntil: 0}, 0))
			.rejects.toThrow(/nut-js: nut down.*fallback: fb down/);
		await expect(grabWith(async () => Promise.reject(new Error('nut down')), undefined, {skipNutUntil: 0}, 0)).rejects.toThrow('Failed to take screenshot: nut down');
	});
});
