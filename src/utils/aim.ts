/*
 * aim: turn a game camera until a point on screen sits under the crosshair, in one tool call.
 *
 * The model can say where a target is, but not how far to move the mouse to get there: that depends
 * on the game's sensitivity and field of view, and isn't even linear (the angle to a point is the
 * arctangent of its distance from the centre). So instead of converting once and hoping, this runs a
 * short closed loop locally: cut out a small patch around the target, move the mouse, look again,
 * find the patch by template matching, and correct. Each look also measures how many mouse counts
 * move the image one point, so the gain is learned on the way (and can be remembered per app, to
 * start the next aim close to right).
 *
 * Everything here is in logical screen points; `move` sends raw mouse counts (relative motion).
 */

/** An image: grey (c 1, the default) or colour (c 3, RGB), pixels interleaved row by row. */
export type Gray = {w: number; h: number; data: Uint8Array; c?: number};
export type Pt = {x: number; y: number};
export type Rect = {x: number; y: number; w: number; h: number};

/** Counts per point, per axis. Positive: moving the mouse right/down moves the view right/down. */
export type Gain = {x: number; y: number};

export type AimDeps = {
	/** Capture of a logical rect, at one pixel per point (colour matches far better than grey). */
	grab: (rect: Rect) => Promise<Gray>;
	/** Relative mouse motion, in counts. */
	move: (dx: number, dy: number) => Promise<void>;
	sleep: (ms: number) => Promise<void>;
};

export type AimOptions = {
	target: Pt;
	crosshair: Pt;
	screen: {width: number; height: number};
	/** Prior gain, e.g. remembered from the last aim in this app. */
	gain?: Gain | undefined;
	/** Done when the target is this close to the crosshair (points). */
	tolerance?: number;
	maxSteps?: number;
	/** Extra time for the game to finish drawing the turn once the screen shows it changing. */
	settleMs?: number;
	/** Longest to wait for the screen to show a move at all. */
	maxWaitMs?: number;
};

export type AimStep = {counts: [number, number]; error_before: number; error_after?: number; score?: number};

export type AimResult = {
	ok: boolean;
	/** Distance from the crosshair to where the target ended up, in points. */
	residual: number;
	steps: AimStep[];
	gain?: Gain | undefined;
	/** Why it stopped short, when it did. */
	reason?: string | undefined;
	/** Where the target was last seen (points). */
	target: Pt;
};

/** Template half-sizes to try, in points: the smallest with enough texture to match is used. */
const halves = [20, 32, 48, 64];
/** The largest, for sizing the region looked at. */
const half = halves.at(-1)!;

/**
 * Cut a patch centred on (cx, cy) in `img`: the smallest of `halves` whose pixels vary enough to
 * be matched. A target is often a flat colour, so the patch has to reach past its edges.
 */
export function cutTemplate(img: Gray, cx: number, cy: number): Gray {
	let tpl: Gray | undefined;
	for (const h of halves) {
		tpl = crop(img, Math.round(cx) - h, Math.round(cy) - h, (2 * h) + 1, (2 * h) + 1);
		let sum = 0;
		let sq = 0;
		for (const v of tpl.data) {
			sum += v;
			sq += v * v;
		}

		const n = tpl.data.length;
		if ((sq / n) - ((sum / n) ** 2) >= 100) {
			return tpl;
		}
	}

	return tpl!;
}

/** First move when no gain is known: small enough to keep the target in view at any sensitivity. */
const probeCounts = 24;
/** Below this, a match is treated as lost. */
const minScore = 0.55;

export function crop(img: Gray, x0: number, y0: number, w: number, h: number): Gray {
	const c = img.c ?? 1;
	const data = new Uint8Array(w * h * c);
	for (let y = 0; y < h; y++) {
		const sy = Math.min(img.h - 1, Math.max(0, y0 + y));
		for (let x = 0; x < w; x++) {
			const sx = Math.min(img.w - 1, Math.max(0, x0 + x));
			for (let k = 0; k < c; k++) {
				data[(((y * w) + x) * c) + k] = img.data[(((sy * img.w) + sx) * c) + k]!;
			}
		}
	}

	return {
		w, h, data, c,
	};
}

/** Halve both sides by averaging 2 x 2 blocks. */
export function halve(img: Gray): Gray {
	const c = img.c ?? 1;
	const w = Math.max(1, Math.floor(img.w / 2));
	const h = Math.max(1, Math.floor(img.h / 2));
	const data = new Uint8Array(w * h * c);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = ((2 * y * img.w) + (2 * x)) * c;
			const right = Math.min(1, img.w - 1 - (2 * x)) * c;
			const down = (2 * y) + 1 < img.h ? img.w * c : 0;
			for (let k = 0; k < c; k++) {
				data[(((y * w) + x) * c) + k] = Math.floor((img.data[i + k]! + img.data[i + right + k]! + img.data[i + down + k]! + img.data[i + down + right + k]! + 2) / 4);
			}
		}
	}

	return {
		w, h, data, c,
	};
}

/**
 * Normalised cross-correlation of `tpl` at every top-left position in [x0, x1] x [y0, y1] of `img`
 * (clamped so the template stays inside), every `stride` pixels. Returns the best top-left corner.
 * A flat template (no texture) correlates with nothing, so it scores 0.
 */
export function matchTemplate(img: Gray, tpl: Gray, area: {x0: number; y0: number; x1: number; y1: number}, stride = 1): {x: number; y: number; score: number} {
	const c = tpl.c ?? 1;
	if ((img.c ?? 1) !== c) {
		throw new Error('matchTemplate: image and template have different channels');
	}

	const n = tpl.w * tpl.h * c;
	const rowLen = tpl.w * c;
	let tSum = 0;
	let tSq = 0;
	for (let i = 0; i < n; i++) {
		tSum += tpl.data[i]!;
		tSq += tpl.data[i]! * tpl.data[i]!;
	}

	const tMean = tSum / n;
	const tVar = tSq - (tSum * tMean);
	const best = {x: -1, y: -1, score: -2};
	if (tVar < n * 4) {
		return {...best, score: 0};
	}

	const x0 = Math.max(0, Math.floor(area.x0));
	const y0 = Math.max(0, Math.floor(area.y0));
	const x1 = Math.min(img.w - tpl.w, Math.ceil(area.x1));
	const y1 = Math.min(img.h - tpl.h, Math.ceil(area.y1));
	for (let y = y0; y <= y1; y += stride) {
		for (let x = x0; x <= x1; x += stride) {
			let s = 0;
			let sq = 0;
			let cross = 0;
			for (let ty = 0; ty < tpl.h; ty++) {
				const row = (((y + ty) * img.w) + x) * c;
				const trow = ty * rowLen;
				for (let tx = 0; tx < rowLen; tx++) {
					const v = img.data[row + tx]!;
					s += v;
					sq += v * v;
					cross += v * tpl.data[trow + tx]!;
				}
			}

			const iVar = sq - ((s * s) / n);
			const score = iVar <= 0 ? 0 : (cross - (s * tMean)) / Math.sqrt(iVar * tVar);
			if (score > best.score) {
				best.x = x;
				best.y = y;
				best.score = score;
			}
		}
	}

	return best;
}

/**
 * Find the centre of `tpl` in `img` near `around` (image pixels), within `radius`: a coarse search at
 * half resolution, then a fine one around its best match.
 */
export function locate(img: Gray, tpl: Gray, around: Pt, radius: number): {x: number; y: number; score: number} {
	const small = halve(img);
	const smallTpl = halve(tpl);
	const cx = (around.x / 2) - (smallTpl.w / 2);
	const cy = (around.y / 2) - (smallTpl.h / 2);
	const r = radius / 2;
	const coarse = matchTemplate(small, smallTpl, {
		x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r,
	});
	if (coarse.x < 0) {
		return {x: around.x, y: around.y, score: coarse.score};
	}

	const fx = coarse.x * 2;
	const fy = coarse.y * 2;
	const fine = matchTemplate(img, tpl, {
		x0: fx - 3, y0: fy - 3, x1: fx + 3, y1: fy + 3,
	});
	return {x: fine.x + (tpl.w / 2), y: fine.y + (tpl.h / 2), score: fine.score};
}

const clampRect = (r: Rect, screen: {width: number; height: number}): Rect => {
	const x = Math.max(0, Math.floor(r.x));
	const y = Math.max(0, Math.floor(r.y));
	return {
		x, y, w: Math.max(1, Math.min(screen.width, Math.ceil(r.x + r.w)) - x), h: Math.max(1, Math.min(screen.height, Math.ceil(r.y + r.h)) - y),
	};
};

/** The region to look at: covers the target and the crosshair, with room around both. */
function regionFor(target: Pt, crosshair: Pt, screen: {width: number; height: number}): Rect {
	const pad = half + 80;
	const x0 = Math.min(target.x, crosshair.x) - pad;
	const y0 = Math.min(target.y, crosshair.y) - pad;
	const x1 = Math.max(target.x, crosshair.x) + pad;
	const y1 = Math.max(target.y, crosshair.y) + pad;
	return clampRect({
		x: x0, y: y0, w: x1 - x0, h: y1 - y0,
	}, screen);
}

/** Learn the gain on one axis from a move of `counts` that shifted the view by `moved` points. */
function learn(counts: number, moved: number, prior: number | undefined): number | undefined {
	if (Math.abs(counts) < 3 || Math.abs(moved) < 3) {
		return prior;
	}

	const seen = counts / moved;
	// The view's response flattens away from the centre, so trust the newest measurement most
	return prior === undefined ? seen : (0.25 * prior) + (0.75 * seen);
}

/** Poll `rect` until it differs from `before` (a moved view), or `maxMs` passes. */
async function waitForChange(deps: AimDeps, rect: Rect, before: Gray, maxMs: number): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < maxMs) {
		// eslint-disable-next-line no-await-in-loop
		const now = await deps.grab(rect);
		if (now.w !== before.w || now.h !== before.h) {
			return;
		}

		let changed = 0;
		for (let i = 0; i < now.data.length; i++) {
			if (Math.abs(now.data[i]! - before.data[i]!) > 8) {
				changed += 1;
			}
		}

		if (changed > now.data.length * 0.005) {
			return;
		}

		// eslint-disable-next-line no-await-in-loop
		await deps.sleep(10);
	}
}

export async function aimLoop(deps: AimDeps, opts: AimOptions): Promise<AimResult> {
	const tolerance = opts.tolerance ?? 4;
	const maxSteps = opts.maxSteps ?? 6;
	const settleMs = opts.settleMs ?? 20;
	const maxWaitMs = opts.maxWaitMs ?? 400;
	const {crosshair, screen} = opts;
	let gx = opts.gain?.x;
	let gy = opts.gain?.y;
	let target = {...opts.target};
	const steps: AimStep[] = [];
	// Close enough: the tolerance, or what one mouse count moves the view (the mouse can step no finer, and matching adds a point or two), since a
	// game with high sensitivity can't put the target any closer (Roblox: about 7.7 points a count)
	const reach = () => {
		const g = Math.min(Math.abs(gx ?? Infinity), Math.abs(gy ?? Infinity));
		return Number.isFinite(g) && g > 0 ? Math.max(tolerance, 1 / g) : tolerance;
	};

	let region = regionFor(target, crosshair, screen);
	let frame = await deps.grab(region);
	let tpl = cutTemplate(frame, target.x - region.x, target.y - region.y);
	const done = (ok: boolean, reason?: string): AimResult => {
		const residual = Math.round(Math.hypot(target.x - crosshair.x, target.y - crosshair.y) * 10) / 10;
		return {
			ok, residual, steps, gain: gx !== undefined && gy !== undefined ? {x: gx, y: gy} : undefined, reason, target,
		};
	};

	for (let i = 0; i < maxSteps; i++) {
		const ex = target.x - crosshair.x;
		const ey = target.y - crosshair.y;
		const error = Math.hypot(ex, ey);
		if (error <= reach()) {
			return done(true);
		}

		// Without a known gain, a small probe in the target's direction measures it first
		const known = gx !== undefined || gy !== undefined;
		const g = {x: gx ?? gy, y: gy ?? gx};
		let cx: number;
		let cy: number;
		if (known) {
			cx = Math.round(ex * g.x!);
			cy = Math.round(ey * g.y!);
		} else {
			cx = Math.round((probeCounts * ex) / error);
			cy = Math.round((probeCounts * ey) / error);
		}

		if (cx === 0 && cy === 0) {
			cx = Math.sign(ex);
			cy = Math.sign(ey);
		}

		const step: AimStep = {counts: [cx, cy], error_before: Math.round(error * 10) / 10};
		steps.push(step);
		// eslint-disable-next-line no-await-in-loop
		await deps.move(cx, cy);
		// The turned view reaches the screen a few frames later (about 50-70 ms after the move in Roblox
		// on macOS): wait until the region looked at changes, then one more frame for the turn to finish
		// eslint-disable-next-line no-await-in-loop
		await waitForChange(deps, region, frame, maxWaitMs);
		// eslint-disable-next-line no-await-in-loop
		await deps.sleep(settleMs);

		// Where the target should be now, if the gain is right
		const predicted = known ? {x: target.x - (cx / g.x!), y: target.y - (cy / g.y!)} : target;
		region = regionFor(predicted, crosshair, screen);
		// eslint-disable-next-line no-await-in-loop
		frame = await deps.grab(region);
		const radius = Math.max(60, (0.6 * Math.hypot(predicted.x - target.x, predicted.y - target.y)) + 40);
		let found = locate(frame, tpl, {x: predicted.x - region.x, y: predicted.y - region.y}, radius);
		if (found.score < minScore) {
			// Look everywhere in the region before giving up
			found = locate(frame, tpl, {x: frame.w / 2, y: frame.h / 2}, Math.max(frame.w, frame.h));
		}

		step.score = Math.round(found.score * 100) / 100;
		if (found.score < minScore) {
			return done(false, 'lost the target: it changed or left the view after the move');
		}

		const now = {x: found.x + region.x, y: found.y + region.y};
		gx = learn(cx, target.x - now.x, gx);
		gy = learn(cy, target.y - now.y, gy);
		target = now;
		step.error_after = Math.round(Math.hypot(target.x - crosshair.x, target.y - crosshair.y) * 10) / 10;
		// Re-cut the patch: perspective and lighting change as the view turns
		tpl = cutTemplate(frame, target.x - region.x, target.y - region.y);
	}

	const residual = Math.hypot(target.x - crosshair.x, target.y - crosshair.y);
	return done(residual <= reach(), residual <= reach() ? undefined : `still ${Math.round(residual)} points off after ${maxSteps} moves`);
}

/**
 * Find a game's 3D view on screen: turn the camera a little, see which part of the screen changed
 * (the view does; panels, toolbars and the desktop don't), and turn back. Returns the bounding box of
 * the rows and columns where enough pixels changed, or undefined if too little did.
 */
export async function findView(
	deps: AimDeps & {grabScreen: () => Promise<Gray & {scale: number}>},
	screen: {width: number; height: number},
	counts = 40,
	threshold = 3,
): Promise<Rect | undefined> {
	const before = await deps.grabScreen();
	await deps.move(counts, counts);
	// A turn reaches the screen 50-120 ms after the move; wait well past that, both ways, or the next
	// capture (here, or the aim that follows) shows a view that's already gone
	await deps.sleep(250);
	const after = await deps.grabScreen();
	await deps.move(-counts, -counts);
	await deps.sleep(250);
	if (before.w !== after.w || before.h !== after.h) {
		return undefined;
	}

	const {w, h} = before;
	const changed = new Uint8Array(w * h);
	for (let i = 0; i < w * h; i++) {
		changed[i] = Math.abs(before.data[i]! - after.data[i]!) > threshold ? 1 : 0;
	}

	const span = (count: number, len: number, at: (i: number, j: number) => number) => {
		const hits: boolean[] = [];
		for (let i = 0; i < count; i++) {
			let n = 0;
			for (let j = 0; j < len; j++) {
				n += at(i, j);
			}

			hits.push(n / len > 0.12);
		}

		// The longest run of changed lines: the view is one solid block
		let best = [0, -1];
		let start = -1;
		for (let i = 0; i <= count; i++) {
			if (i < count && hits[i]) {
				start = start < 0 ? i : start;
			} else if (start >= 0) {
				if (i - start > best[1]! - best[0]! + 1) {
					best = [start, i - 1];
				}

				start = -1;
			}
		}

		return best as [number, number];
	};

	const [x0, x1] = span(w, h, (x, y) => changed[(y * w) + x]!);
	const [y0, y1] = span(h, w, (y, x) => changed[(y * w) + x]!);
	if (x1 - x0 < w * 0.2 || y1 - y0 < h * 0.2) {
		return undefined;
	}

	const k = 1 / before.scale;
	return clampRect({
		x: x0 * k, y: y0 * k, w: (x1 - x0 + 1) * k, h: (y1 - y0 + 1) * k,
	}, screen);
}

/** Whether most of the screen changed between two grey thumbnails of it (a camera jump, not a flicker). */
export function viewJumped(a: Gray, b: Gray): boolean {
	if (a.w !== b.w || a.h !== b.h) {
		return true;
	}

	let changed = 0;
	for (let i = 0; i < a.data.length; i++) {
		if (Math.abs(a.data[i]! - b.data[i]!) > 12) {
			changed += 1;
		}
	}

	return changed > a.data.length * 0.2;
}
