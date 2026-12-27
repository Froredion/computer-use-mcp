/* eslint-disable no-await-in-loop, no-plusplus -- frame-by-frame simulation */
import {describe, expect, it} from 'vitest';
import type {Detection} from './detector.js';
import {pick, track, walkTo} from './walk.js';

/**
 * A flat world seen by a pinhole camera: the player at (x, z) facing yaw, objects as upright boxes.
 * Turning is mouse counts × degPerCount; holding "w" walks at `speed` units a second (blocked by
 * walls); "a"/"d" step sideways. Time only passes in sleep() and look(), like the real loop's frames.
 */
class World {
	x = 0;
	z = 0;
	yaw = 0; // degrees, 0 = facing +z
	pitch = 0;
	t = 0;
	held = new Set<string>();
	keyLog: [string, boolean][] = [];
	objects: {cls: string; x: number; z: number; h: number; w: number; vx?: number; vz?: number}[] = [];
	walls: {x0: number; z0: number; x1: number; z1: number; low?: boolean}[] = [];
	readonly view = {w: 1200, h: 560};
	hfov = 100;
	speed = 16;
	frameMs = 55;
	degPerCount = 0.5;
	/** Detector imperfections: missed frames, box jitter, how old a frame is (ms), random numbers. */
	noise = {
		miss: 0, jitter: 0, lag: 0, rand: Math.random, realScores: false, pointer: false,
	};

	private readonly past: {t: number; dets: Detection[]}[] = [];

	get focal() {
		return (this.view.w / 2) / Math.tan((this.hfov / 2) * Math.PI / 180);
	}

	advance(ms: number) {
		// The view in the past frames is what it was; record the current one at each step for lag
		if (this.noise.lag > 0) {
			this.past.push({t: this.t, dets: this.detections()});
		}

		const steps = Math.ceil(ms / 10);
		for (let i = 0; i < steps; i++) {
			const dt = ms / steps / 1000;
			const r = this.yaw * Math.PI / 180;
			let mx = 0;
			let mz = 0;
			if (this.held.has('w')) {
				mx += Math.sin(r);
				mz += Math.cos(r);
			}

			if (this.held.has('d')) {
				mx += Math.cos(r);
				mz -= Math.sin(r);
			}

			if (this.held.has('a')) {
				mx -= Math.cos(r);
				mz += Math.sin(r);
			}

			// Blocked moves slide along the wall, axis by axis
			const inWall = (x: number, z: number) => this.walls.some((w) => x > w.x0 && x < w.x1 && z > w.z0 && z < w.z1);
			const nx = this.x + (mx * this.speed * dt);
			if (!inWall(nx, this.z)) {
				this.x = nx;
			}

			const nz = this.z + (mz * this.speed * dt);
			if (!inWall(this.x, nz)) {
				this.z = nz;
			}

			for (const o of this.objects) {
				o.x += (o.vx ?? 0) * dt;
				o.z += (o.vz ?? 0) * dt;
			}
		}

		this.t += ms;
	}

	detections(): Detection[] {
		const r = this.yaw * Math.PI / 180;
		const out: Detection[] = [];
		for (const o of this.objects) {
			const dx = o.x - this.x;
			const dz = o.z - this.z;
			const fwd = (dx * Math.sin(r)) + (dz * Math.cos(r));
			const right = (dx * Math.cos(r)) - (dz * Math.sin(r));
			if (fwd < 0.5) {
				continue;
			}

			// Hidden behind a wall? (sampled along the line of sight)
			let hidden = false;
			for (let s = 0.05; s < 1; s += 0.05) {
				const px = this.x + (dx * s);
				const pz = this.z + (dz * s);
				if (this.walls.some((w) => !w.low && px > w.x0 && px < w.x1 && pz > w.z0 && pz < w.z1)) {
					hidden = true;
				}
			}

			const sx = (this.view.w / 2) + (this.focal * right / fwd);
			const pitchShift = this.focal * Math.tan(this.pitch * Math.PI / 180);
			// Eye at height 4.5, object standing on the ground
			const top = (this.view.h / 2) + pitchShift + (this.focal * (4.5 - o.h) / fwd);
			const bottom = (this.view.h / 2) + pitchShift + (this.focal * 4.5 / fwd);
			const w = this.focal * o.w / fwd;
			if (hidden || sx + (w / 2) < 0 || sx - (w / 2) > this.view.w) {
				continue;
			}

			const y0 = Math.max(0, top);
			const y1 = Math.min(this.view.h, bottom);
			if (y1 - y0 < 3) {
				continue;
			}

			out.push({
				cls: o.cls, score: 0.9, x: sx - (w / 2), y: y0, w, h: y1 - y0,
			});
		}

		return out;
	}

	distanceTo(cls: string) {
		const o = this.objects.find((p) => p.cls === cls)!;
		return Math.hypot(o.x - this.x, o.z - this.z);
	}

	deps() {
		return {
			look: async () => {
				this.advance(this.frameMs);
				this.past.push({t: this.t, dets: this.detections()});
				// The newest frame at least `lag` ms old: what a capture shows of a game lagging its input
				const frame = this.past.findLast((f) => f.t <= this.t - this.noise.lag)?.dets ?? [];
				const {miss, jitter, rand} = this.noise;
				const seen = frame.filter(() => rand() >= miss).map((d) => ({
					...d,
					// Like a real detector: small (far) things score lower, and vary from frame to frame
					score: Math.min(0.95, (this.noise.realScores ? 0.25 + (d.h / 60) : 0.9) + ((rand() - 0.5) * 0.2)),
					x: d.x + ((rand() - 0.5) * 2 * jitter * d.w),
					y: d.y + ((rand() - 0.5) * 2 * jitter * d.h),
					w: d.w * (1 + ((rand() - 0.5) * 2 * jitter)),
					h: d.h * (1 + ((rand() - 0.5) * 2 * jitter)),
				}));
				// A game's own pointer at the centre of the view, mistaken for a package now and then
				if (this.noise.pointer && rand() < 0.6) {
					seen.push({
						cls: 'package', score: 0.35 + (rand() * 0.12), x: (this.view.w / 2) - 8, y: (this.view.h / 2) - 10, w: 16, h: 20,
					});
				}

				return seen.filter((d) => d.score >= 0.3);
			},
			distance: (d: Detection) => {
				// k from the pinhole model: distance = focal * height / box height (or by width, cut off)
				const o = this.objects.find((p) => p.cls === d.cls)!;
				if (d.y <= 1 || d.y + d.h >= this.view.h - 1) {
					return d.x <= 1 || d.x + d.w >= this.view.w - 1 ? undefined : this.focal * o.w / d.w;
				}

				return this.focal * o.h / d.h;
			},
			turn: async (dx: number, dy: number) => {
				if (process.env.WALK_DEBUG) {
					process.stderr.write(`TRC ${[Math.round(this.t), 'turn', dx, dy, 'yaw', this.yaw.toFixed(0), 'deg', this.degPerCount.toFixed(2), 'bearing', (Math.atan2(this.objects[0]!.x - this.x, this.objects[0]!.z - this.z) * 57.3).toFixed(0), 'pitch', this.pitch.toFixed(0), 'd', this.distanceTo('package').toFixed(1), JSON.stringify(this.detections().filter((d) => d.cls === 'package').map((d) => [Math.round(d.x), Math.round(d.y), Math.round(d.w), Math.round(d.h)]))].join(' ')}\n`);
				}

				this.yaw += dx * this.degPerCount;
				this.pitch = Math.max(-80, Math.min(80, this.pitch - (dy * this.degPerCount)));
			},
			key: async (name: string, down: boolean) => {
				if (process.env.WALK_DEBUG) {
					process.stderr.write(`TRC ${Math.round(this.t)} ${name} ${down} ${this.x.toFixed(1)} ${this.z.toFixed(1)} ${this.yaw.toFixed(0)}\n`);
				}

				this.keyLog.push([name, down]);
				if (down) {
					this.held.add(name);
				} else {
					this.held.delete(name);
				}
			},
			sleep: async (ms: number) => {
				this.advance(ms);
			},
			now: () => this.t,
			trace: process.env.WALK_DEBUG ? (f: Record<string, unknown>) => process.stderr.write(`FRM ${JSON.stringify(f)}\n`) : undefined,
		};
	}
}

describe('walkTo', () => {
	it('walks up to something ahead and a little to the side, and stops close', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 8, z: 40, h: 1.6, w: 2,
		});
		const r = await walkTo(w.deps(), {cls: 'package', view: w.view, stopAt: 5});
		expect(r.reason).toBeUndefined();
		expect(w.distanceTo('package')).toBeLessThan(6);
		expect(w.held.size).toBe(0);
		expect(r.gain).toBeGreaterThan(0);
	});

	it('picks the one nearest a given point when several are in view', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: -10, z: 30, h: 1.6, w: 2,
		}, {
			cls: 'package', x: 12, z: 50, h: 1.6, w: 2,
		});
		const first = w.detections().find((d) => d.x > w.view.w / 2)!;
		const r = await walkTo(w.deps(), {cls: 'package', view: w.view, near: {x: first.x + (first.w / 2), y: first.y}});
		expect(r.ok).toBe(true);
		expect(Math.hypot(12 - w.x, 50 - w.z)).toBeLessThan(6);
	});

	it('turns around to find something behind', async () => {
		const w = new World();
		w.objects.push({
			cls: 'counter', x: 5, z: -30, h: 7, w: 9,
		});
		const r = await walkTo(w.deps(), {
			cls: 'counter', view: w.view, stopAt: 6, gain: 1 / (w.degPerCount * w.focal / 57.3),
		});
		expect(r.ok).toBe(true);
		expect(r.searched_turns).toBeGreaterThan(0);
		expect(w.distanceTo('counter')).toBeLessThan(7);
	});

	it('follows something that moves', async () => {
		const w = new World();
		w.objects.push({
			cls: 'person', x: 0, z: 40, h: 5, w: 2, vx: 3, vz: 0,
		});
		const r = await walkTo(w.deps(), {cls: 'person', view: w.view, stopAt: 5});
		expect(r.ok).toBe(true);
		expect(w.distanceTo('person')).toBeLessThan(6.5);
	});

	it('steps around a wall in the way', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 0, z: 40, h: 1.6, w: 2,
		});
		// A low wall (it doesn't hide the package) across the path, open on both sides past 3 units
		w.walls.push({
			x0: -3, z0: 15, x1: 3, z1: 17, low: true,
		});
		const r = await walkTo(w.deps(), {cls: 'package', view: w.view, stopAt: 5});
		expect(r.reason ?? 'ok').toBe('ok');
		expect(r.sidesteps).toBeGreaterThan(0);
	});

	it('hands back when the target disappears, with every key released', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 0, z: 60, h: 1.6, w: 2,
		});
		const deps = w.deps();
		const {look} = deps;
		let n = 0;
		deps.look = async () => (++n > 12 ? (w.advance(w.frameMs), []) : look());
		const r = await walkTo(deps, {cls: 'package', view: w.view});
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/lost sight/);
		expect(w.held.size).toBe(0);
	});

	it('walks on toward a far target the detector drops for a while, and gets there', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 3, z: 60, h: 1.6, w: 2,
		});
		const deps = w.deps();
		const {look} = deps;
		let gapFrom: number | undefined;
		// After 15 frames, nothing at all for 2 s of game time (far away, it scores too low)
		let n = 0;
		deps.look = async () => {
			if (++n === 15) {
				gapFrom = w.t;
			}

			if (gapFrom !== undefined && w.t - gapFrom < 2000) {
				w.advance(w.frameMs);
				return [];
			}

			return look();
		};

		const r = await walkTo(deps, {cls: 'package', view: w.view, stopAt: 5});
		expect(r.ok, r.reason).toBe(true);
		expect(w.distanceTo('package')).toBeLessThan(7);
	});

	it('doesn\'t walk far after something seen in only a frame or two (it may not be one)', async () => {
		const w = new World();
		w.objects.push({
			cls: 'counter', x: 4, z: 156, h: 4, w: 6,
		});
		const deps = w.deps();
		const {look} = deps;
		let n = 0;
		deps.look = async () => {
			n++;
			if (n > 2 && w.distanceTo('counter') > 100) {
				w.advance(w.frameMs);
				return [];
			}

			return look();
		};

		const r = await walkTo(deps, {
			cls: 'counter', view: w.view, stopAt: 5, timeoutMs: 40_000,
		});
		expect(r.ok).toBe(false);
		// About 2.5 s of walking on at 16 units a second, twice at most: well short of 156
		expect(w.distanceTo('counter')).toBeGreaterThan(80);
	});

	it('turns to find a close target that went out of view to a side', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 0, z: 22, h: 1.6, w: 2,
		});
		const deps = w.deps();
		const {look} = deps;
		// Knocked round 70 degrees once close: the target is out of view, off the left
		let knocked = false;
		deps.look = async () => {
			if (!knocked && w.distanceTo('package') < 12) {
				knocked = true;
				w.yaw += 70;
			}

			return look();
		};

		const r = await walkTo(deps, {cls: 'package', view: w.view, stopAt: 5});
		expect(r.ok, r.reason).toBe(true);
		expect(w.distanceTo('package')).toBeLessThan(7);
		expect(r.searched_turns).toBeGreaterThan(0);
	});

	it('keeps a sane turn rate through many losses', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 4, z: 60, h: 1.6, w: 2,
		});
		const deps = w.deps();
		const {look} = deps;
		// Drops out for 0.5 s of every 1.2 s, right after turns too
		deps.look = async () => {
			if (w.t % 1200 > 700) {
				w.advance(w.frameMs);
				return [];
			}

			return look();
		};

		const truth = 1 / (w.degPerCount * w.focal / 57.3);
		const r = await walkTo(deps, {
			cls: 'package', view: w.view, stopAt: 5, gain: truth,
		});
		expect(Math.abs(r.gain! / truth)).toBeGreaterThan(0.45);
	});

	it('counts a close thing that goes under the camera as reached (no distance fit, size not reached yet)', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 2, z: 30, h: 1.6, w: 2,
		});
		const deps = w.deps();
		deps.distance = () => undefined;
		const {look} = deps;
		// The detector stops seeing it once it's this close (under the camera, as in a game)
		deps.look = async () => (w.distanceTo('package') < 4 ? (w.advance(w.frameMs), []) : look());
		const r = await walkTo(deps, {cls: 'package', view: w.view, stopHeight: 0.4});
		expect(r.ok, r.reason).toBe(true);
		expect(w.distanceTo('package')).toBeLessThan(6);
		expect(w.held.size).toBe(0);
	});

	it('stops where a big thing right ahead vanishes (a game prompt over it), instead of walking past it', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 0, z: 30, h: 1.6, w: 2,
		});
		const deps = w.deps();
		deps.distance = () => undefined;
		const {look} = deps;
		// Hidden while still well up in the view, short of the size that counts as arrived
		deps.look = async () => (w.distanceTo('package') < 10 ? (w.advance(w.frameMs), []) : look());
		const r = await walkTo(deps, {cls: 'package', view: w.view, stopHeight: 0.4});
		expect(r.ok).toBe(false);
		expect(r.reason).toBe('lost sight of the package right ahead');
		expect(w.distanceTo('package')).toBeGreaterThan(4);
		expect(w.distanceTo('package')).toBeLessThan(10);
		expect(w.held.size).toBe(0);
	});

	it('walks toward a spot to find something too far to see, then to it', async () => {
		const w = new World();
		w.noise.realScores = true;
		// 180 away, 20 degrees right: too small to be picked from here
		const bearing = 20 * Math.PI / 180;
		w.objects.push({
			cls: 'package', x: Math.sin(bearing) * 180, z: Math.cos(bearing) * 180, h: 1.6, w: 2,
		});
		const spot = {x: (w.view.w / 2) + (w.focal * Math.tan(bearing)), y: w.view.h / 2};
		const r = await walkTo(w.deps(), {
			cls: 'package', view: w.view, near: spot, toward: true, towardMs: 15_000, timeoutMs: 40_000, pickScore: 0.5, gain: 1 / (w.degPerCount * w.focal / 57.3),
		});
		expect(r.ok).toBe(true);
		expect(w.distanceTo('package')).toBeLessThan(7);
	});

	it('says so when walking toward a spot shows nothing', async () => {
		const w = new World();
		const r = await walkTo(w.deps(), {
			cls: 'package', view: w.view, near: {x: 300, y: 280}, toward: true, towardMs: 2000, gain: 1 / (w.degPerCount * w.focal / 57.3),
		});
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/walked toward the spot/);
		expect(w.held.size).toBe(0);
	});

	it('gives up on a target it cannot reach', async () => {
		const w = new World();
		w.objects.push({
			cls: 'package', x: 0, z: 40, h: 1.6, w: 2,
		});
		w.walls.push({
			x0: -50, z0: 15, x1: 50, z1: 17, low: true,
		});
		const r = await walkTo(w.deps(), {cls: 'package', view: w.view, timeoutMs: 60_000});
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/blocked/);
		expect(w.held.size).toBe(0);
	});

	it('says so when nothing of the class is anywhere', async () => {
		const w = new World();
		w.objects.push({
			cls: 'person', x: 0, z: 20, h: 5, w: 2,
		});
		const r = await walkTo(w.deps(), {cls: 'package', view: w.view, gain: 1});
		expect(r.ok).toBe(false);
		expect(r.reason).toMatch(/no package/);
	});
});

/** Seeded random numbers (mulberry32), so a failing world can be replayed. */
/* eslint-disable no-bitwise -- the generator is bit mixing */
function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6D_2B_79_F5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}
/* eslint-enable no-bitwise */

describe('walkTo in random worlds', () => {
	it('reaches the target in nearly every one, despite a noisy detector', async () => {
		const failures: string[] = [];
		const n = 300;
		const only = Number(process.env.WALK_SEED ?? 0);
		for (let seed = only || 1; seed <= (only || n); seed++) {
			const r = rng(seed);
			const w = new World();
			w.noise = {
				miss: 0.15, jitter: 0.06, lag: 80, rand: r, realScores: true, pointer: true,
			};
			w.degPerCount = 0.2 + (r() * 0.6);
			w.yaw = r() * 360;
			// The target somewhere within 70 units, maybe walking; a decoy of the same class far away
			const ang = r() * Math.PI * 2;
			const dist = 15 + (r() * 55);
			const moving = r() < 0.3;
			w.objects.push({
				cls: 'package', x: Math.sin(ang) * dist, z: Math.cos(ang) * dist, h: 1.6, w: 2, vx: moving ? (r() - 0.5) * 6 : 0, vz: moving ? (r() - 0.5) * 6 : 0,
			});
			w.objects.push({
				cls: 'person', x: (r() - 0.5) * 60, z: (r() - 0.5) * 60, h: 5, w: 2,
			});
			// Sometimes a low obstacle across the straight path
			if (r() < 0.3) {
				const mx = Math.sin(ang) * dist * 0.5;
				const mz = Math.cos(ang) * dist * 0.5;
				w.walls.push({
					x0: mx - 2.5, z0: mz - 2.5, x1: mx + 2.5, z1: mz + 2.5, low: true,
				});
			}

			const res = await walkTo(w.deps(), {
				cls: 'package', view: w.view, stopAt: 5, timeoutMs: 40_000, pickScore: 0.5,
			});
			const d = w.distanceTo('package');
			if (!res.ok || d > 7 || w.held.size > 0) {
				failures.push(`seed ${seed}: ${res.reason ?? 'stopped'} at ${d.toFixed(1)} (frames ${res.frames}, sidesteps ${res.sidesteps})`);
			}
		}

		if (process.env.WALK_DEBUG) {
			process.stderr.write(`${failures.join('\n')}\n`);
		}

		// Report what failed, so a regression shows its cases
		expect(failures.length, failures.join('\n')).toBeLessThanOrEqual(n * 0.03);
	});
});

describe('track and pick', () => {
	const d = (x: number, y: number, w = 20, h = 40, cls = 'person'): Detection => ({
		cls, score: 0.9, x, y, w, h,
	});
	it('continues the nearest detection of the class, not a far one', () => {
		expect(track([d(500, 100), d(105, 100), d(110, 100, 20, 40, 'package')], 'person', d(100, 100))?.x).toBe(105);
		expect(track([d(900, 100)], 'person', d(100, 100))).toBeUndefined();
	});

	it('picks the biggest, or the one nearest a point', () => {
		expect(pick([d(0, 0, 10, 20), d(300, 0, 30, 60)], 'person')?.x).toBe(300);
		expect(pick([d(0, 0, 10, 20), d(300, 0, 30, 60)], 'person', {x: 5, y: 5})?.x).toBe(0);
	});
});
