import {describe, expect, it} from 'vitest';
import {
	aimLoop, halve, locate, matchTemplate, crop, type Gray, type Rect,
} from './aim.js';

/** A deterministic textured world: blobs of varying brightness, so every patch is distinct. */
function world(w: number, h: number, seed = 7): Gray {
	let s = seed;
	const rand = () => {
		s = ((s * 1_103_515_245) + 12_345) % 2_147_483_648;
		return s / 2_147_483_648;
	};

	const data = new Uint8Array(w * h).fill(90);
	for (let k = 0; k < (w * h) / 250; k++) {
		const cx = rand() * w;
		const cy = rand() * h;
		const r = 3 + (rand() * 14);
		const v = Math.floor(rand() * 255);
		for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(h, cy + r); y++) {
			for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(w, cx + r); x++) {
				if (((x - cx) ** 2) + ((y - cy) ** 2) < r * r) {
					data[(y * w) + x] = v;
				}
			}
		}
	}

	return {w, h, data};
}

/**
 * A screen showing a window onto `w`. Mouse counts turn the view by counts / gain points, with a
 * mild non-linearity (bigger turns go a little further), and `invertY` flips the vertical axis.
 */
function camera(w: Gray, gain: number, {invertY = false, screen = {width: 800, height: 600}} = {}) {
	const view = {x: 600, y: 500};
	let moves = 0;
	return {
		screen,
		view,
		get moves() {
			return moves;
		},
		deps: {
			async grab(r: Rect) {
				return crop(w, Math.round(view.x + r.x), Math.round(view.y + r.y), r.w, r.h);
			},
			async move(dx: number, dy: number) {
				moves += 1;
				const bend = (c: number) => (c / gain) * (1 + (Math.abs(c / gain) / 2000));
				view.x += bend(dx);
				view.y += bend(invertY ? -dy : dy);
			},
			async sleep() {
				/* no time passes in the simulation */
			},
		},
	};
}

describe('matchTemplate / locate', () => {
	it('finds a patch cut from the image at its exact place', () => {
		const img = world(300, 200);
		const tpl = crop(img, 140, 60, 41, 41);
		expect(matchTemplate(img, tpl, {
			x0: 100, y0: 20, x1: 180, y1: 100,
		})).toMatchObject({x: 140, y: 60});
		const found = locate(img, tpl, {x: 150, y: 90}, 80);
		expect(found.x).toBeCloseTo(160.5, 0);
		expect(found.y).toBeCloseTo(80.5, 0);
		expect(found.score).toBeGreaterThan(0.95);
	});

	it('scores a flat patch as nothing', () => {
		const flat = {w: 20, h: 20, data: new Uint8Array(400).fill(50)};
		expect(matchTemplate(world(100, 100), flat, {
			x0: 0, y0: 0, x1: 50, y1: 50,
		}).score).toBe(0);
	});

	it('halves by averaging', () => {
		expect([...halve({w: 2, h: 2, data: new Uint8Array([0, 100, 100, 200])}).data]).toEqual([100]);
	});
});

describe('aimLoop', () => {
	const w = world(2200, 1800);
	const crosshair = {x: 400, y: 300};

	for (const gain of [0.4, 1, 3.5]) {
		it(`brings a target to the crosshair with no prior gain (true gain ${gain})`, async () => {
			const cam = camera(w, gain);
			const r = await aimLoop(cam.deps, {target: {x: 650, y: 180}, crosshair, screen: cam.screen});
			expect(r.ok).toBe(true);
			expect(r.residual).toBeLessThanOrEqual(4);
			expect(r.steps.length).toBeLessThanOrEqual(5);
			expect(r.gain!.x).toBeCloseTo(gain, 0);
		});
	}

	it('takes at most three moves when the gain is already known', async () => {
		const cam = camera(w, 2);
		const r = await aimLoop(cam.deps, {
			target: {x: 120, y: 470}, crosshair, screen: cam.screen, gain: {x: 2, y: 2},
		});
		expect(r.ok).toBe(true);
		expect(r.steps.length).toBeLessThanOrEqual(3);
	});

	it('handles an inverted vertical axis', async () => {
		const cam = camera(w, 1, {invertY: true});
		const r = await aimLoop(cam.deps, {target: {x: 500, y: 520}, crosshair, screen: cam.screen});
		expect(r.ok).toBe(true);
		expect(r.gain!.y).toBeLessThan(0);
	});

	it('is done without moving when the target is already under the crosshair', async () => {
		const cam = camera(w, 1);
		const r = await aimLoop(cam.deps, {target: {x: 402, y: 301}, crosshair, screen: cam.screen});
		expect(r).toMatchObject({ok: true, steps: []});
		expect(cam.moves).toBe(0);
	});

	it('reports a lost target instead of guessing', async () => {
		const cam = camera(w, 1);
		// The scene changes completely after the first move
		const {move} = cam.deps;
		cam.deps.move = async (dx, dy) => {
			await move(dx, dy);
			cam.view.x += 900;
		};

		const r = await aimLoop(cam.deps, {target: {x: 600, y: 300}, crosshair, screen: cam.screen});
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/lost/);
	});
});

describe('cutTemplate', () => {
	it('grows past a flat target until the patch has edges to match', async () => {
		const {cutTemplate} = await import('./aim.js');
		// A 100 x 100 flat square on a textured background
		const img = world(400, 400);
		for (let y = 150; y < 250; y++) {
			img.data.fill(60, (y * 400) + 150, (y * 400) + 250);
		}

		expect(cutTemplate(img, 200, 200).w).toBe(129);
		expect(cutTemplate(img, 60, 60).w).toBe(41);
	});

	it('aims at a flat target', async () => {
		const img = world(2200, 1800);
		for (let y = 640; y < 700; y++) {
			img.data.fill(60, (y * 2200) + 1220, (y * 2200) + 1280);
		}

		const cam = camera(img, 1.5);
		// The square is at world (1220..1280, 640..700); the view starts at (600, 500)
		const r = await aimLoop(cam.deps, {target: {x: 650, y: 170}, crosshair: {x: 400, y: 300}, screen: cam.screen});
		expect(r.ok).toBe(true);
	});
});

describe('colour', () => {
	it('aims in colour at a target the same brightness as its flat surroundings', async () => {
		// Flat grey ground, with a red square of the same luminance: invisible in grey
		const w = 2200;
		const h = 1800;
		const data = new Uint8Array(w * h * 3).fill(73);
		const textured = world(w, h);
		for (let i = 0; i < w * h; i++) {
			// Faint texture so the ground isn't perfectly flat
			const v = 73 + Math.floor((textured.data[i]! - 128) / 16);
			data.fill(v, i * 3, (i * 3) + 3);
		}

		for (let y = 640; y < 700; y++) {
			for (let x = 1220; x < 1280; x++) {
				data.set([150, 40, 40], ((y * w) + x) * 3);
			}
		}

		const cam = camera({
			w, h, data, c: 3,
		}, 1.5);
		const r = await aimLoop(cam.deps, {target: {x: 650, y: 170}, crosshair: {x: 400, y: 300}, screen: cam.screen});
		expect(r.ok).toBe(true);
	});
});
