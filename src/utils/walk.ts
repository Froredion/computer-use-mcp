/* eslint-disable no-await-in-loop, no-plusplus -- a frame-by-frame control loop: every step waits on the screen before the next */
/*
 * walk_to: walk a first-person character up to an object, steering by a local detector every frame.
 *
 * The model says what to go to ("package"); this finds it on screen, turns toward it, holds the
 * forward key, re-centres it on every frame (it moves on screen as you walk, and may move itself),
 * steps sideways when progress stalls (a tree, a wall, a person in the way), and stops once the
 * object's size says it's close. Only then does the model get control back, with what happened.
 *
 * Everything here is in the view's own points (0,0 at the view's top-left); `turn` takes mouse
 * counts. Nothing in this file touches the screen or the keyboard: those come in as deps, so the
 * loop can be tested against a simulated world.
 */
import type {Detection} from './detector.js';

export type WalkDeps = {
	/**
	 * Detect objects in the view now, boxes in view points. Include low-confidence ones (say from 0.3):
	 * a target already being tracked is followed through frames where it scores low (small, far
	 * away), while a new target is only chosen from confident detections (`pickScore`).
	 */
	look: () => Promise<Detection[]>;
	/** Rough distance to a detection (game units), if its class has a fit and it isn't cut off. */
	distance: (d: Detection) => number | undefined;
	/** Turn the camera by mouse counts (+x right, +y down). */
	turn: (dx: number, dy: number) => Promise<void>;
	/** Press or release a key ("w", "a", "d"...). */
	key: (name: string, down: boolean) => Promise<void>;
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	/** Called once a frame with what the loop saw and did (for debugging and bench logs). */
	trace?: ((frame: Record<string, unknown>) => void) | undefined;
};

export type WalkOptions = {
	cls: string;
	/** View size in points. */
	view: {w: number; h: number};
	/** Pick the detection nearest this view point (else the nearest object). */
	near?: {x: number; y: number} | undefined;
	/** Stop when the estimated distance is this or less. */
	stopAt?: number;
	/** Or, for classes without a distance fit: stop when the box is this tall (fraction of the view). */
	stopHeight?: number;
	/** The least score to choose a target by (tracking it accepts any score look returns). */
	pickScore?: number;
	/** Mouse counts per view point, if known (else measured on the first turn). */
	gain?: number | undefined;
	timeoutMs?: number;
	/** How long the screen takes to show a turn (games lag input by a few frames). */
	settleMs?: number;
	/** Keys: forward and the two sidesteps. */
	keys?: {forward: string; left: string; right: string};
};

export type WalkResult = {
	ok: boolean;
	/** Why it stopped short. */
	reason?: string;
	/** The last estimate of the distance to the target. */
	distance?: number | undefined;
	/** The target's last box, view points. */
	box?: {x: number; y: number; w: number; h: number} | undefined;
	frames: number;
	ms: number;
	sidesteps: number;
	searched_turns: number;
	gain?: number | undefined;
};

type Box = {x: number; y: number; w: number; h: number};
const centre = (b: Box) => ({x: b.x + (b.w / 2), y: b.y + (b.h / 2)});

/** The detection of `cls` that continues `prev`: the nearest centre, within reason for its size. */
export function track(dets: Detection[], cls: string, prev: Box, slack = 0): Detection | undefined {
	const p = centre(prev);
	let best: Detection | undefined;
	let bestD = Number.POSITIVE_INFINITY;
	for (const d of dets) {
		if (d.cls !== cls) {
			continue;
		}

		const c = centre(d);
		const dist = Math.hypot(c.x - p.x, c.y - p.y);
		// Allowed jump: a few box sizes (it grows and slides as you approach), at least 60 points
		// (plus `slack`: how far off a predicted position may be)
		const allowed = Math.max(60, 2.5 * Math.max(prev.w, prev.h, d.w, d.h)) + slack;
		if (dist < allowed && dist < bestD) {
			best = d;
			bestD = dist;
		}
	}

	return best;
}

/**
 * After a jump of the view (a calibration turn, a sidestep), the same object is wherever it went:
 * take the detection of `cls` most like `prev` in size and height on screen.
 */
export function reacquire(dets: Detection[], cls: string, prev: Box): Detection | undefined {
	return dets.filter((d) => d.cls === cls && d.h > prev.h * 0.6 && d.h < prev.h * 1.6)
		.sort((p, q) => (Math.abs(p.y - prev.y) + Math.abs(p.h - prev.h)) - (Math.abs(q.y - prev.y) + Math.abs(q.h - prev.h)))[0];
}

/** The detection to walk to: nearest `near` if given, else the closest-looking (biggest) one. */
export function pick(dets: Detection[], cls: string, near?: {x: number; y: number}, minScore = 0): Detection | undefined {
	const of = dets.filter((d) => d.cls === cls && d.score >= minScore);
	if (near) {
		return of.sort((p, q) => Math.hypot(centre(p).x - near.x, centre(p).y - near.y) - Math.hypot(centre(q).x - near.x, centre(q).y - near.y))[0];
	}

	return of.sort((p, q) => (q.h * q.w) - (p.h * p.w))[0];
}

export async function walkTo(deps: WalkDeps, opts: WalkOptions): Promise<WalkResult> {
	const {view, cls} = opts;
	const keys = opts.keys ?? {forward: 'w', left: 'a', right: 'd'};
	const stopAt = opts.stopAt ?? 5;
	const timeoutMs = opts.timeoutMs ?? 30_000;
	const settleMs = opts.settleMs ?? 100;
	const pickScore = opts.pickScore ?? 0;
	const t0 = deps.now();
	const held = new Set<string>();
	const press = async (k: string, down: boolean) => {
		if (down === held.has(k)) {
			return;
		}

		await deps.key(k, down);
		if (down) {
			held.add(k);
		} else {
			held.delete(k);
		}
	};

	let {gain} = opts;
	let frames = 0;
	let sidesteps = 0;
	let searched = 0;
	let lastDistance: number | undefined;
	let target: Detection | undefined;
	const result = (ok: boolean, reason?: string): WalkResult => ({
		ok,
		...(reason ? {reason} : {}),
		distance: lastDistance === undefined ? undefined : Math.round(lastDistance * 10) / 10,
		box: target && {
			x: Math.round(target.x), y: Math.round(target.y), w: Math.round(target.w), h: Math.round(target.h),
		},
		frames,
		ms: Math.round(deps.now() - t0),
		sidesteps,
		searched_turns: searched,
		gain,
	});

	const look = async () => {
		frames++;
		return deps.look();
	};

	// The last box whose size gave a distance, to carry the estimate on by its width once the box
	// runs off the bottom of the view (its width still scales with distance; its height doesn't)
	let ref: {w: number; dist: number} | undefined;
	const estimate = (d: Detection): number | undefined => {
		const cutTop = d.y <= view.h * 0.03;
		const cutBottom = d.y + d.h >= view.h * 0.97;
		const cutSide = d.x <= view.w * 0.01 || d.x + d.w >= view.w * 0.99;
		if (!cutTop && !cutBottom) {
			const dist = deps.distance(d);
			if (dist !== undefined && !cutSide) {
				ref = {w: d.w, dist};
			}

			return dist;
		}

		return ref && !cutSide && !cutTop ? ref.dist * ref.w / d.w : undefined;
	};

	const arrived = (d: Detection): boolean => {
		const dist = estimate(d);
		if (dist !== undefined) {
			lastDistance = dist;
			return dist <= stopAt;
		}

		// Without a distance fit: by the box's height
		return opts.stopHeight !== undefined && d.h / view.h >= opts.stopHeight;
	};

	try {
		// Look again until something usable comes back: a detector misses the odd frame
		const lookFor = async (match: (dets: Detection[]) => Detection | undefined, tries = 3) => {
			for (let i = 0; i < tries; i++) {
				const found = match(await look());
				if (found) {
					return found;
				}

				await deps.sleep(30);
			}

			return undefined;
		};

		// Learn the turn rate from anything in view (the target if it's there): a small turn, then
		// how far it moved on screen once the screen shows the turn; bigger turns until it visibly moves
		const calibrate = async (ref0: Detection): Promise<boolean> => {
			let ref = ref0;
			// Toward its side of the view, so the turn brings it toward the middle, not out of view
			// (assuming +counts turns right, which is usual; if not, the measured rate is negative)
			let counts = centre(ref0).x < view.w / 2 ? -8 : 8;
			for (let i = 0; i < 6; i++) {
				const prev = ref;
				const before = centre(prev);
				await deps.turn(counts, 0);
				await deps.sleep(settleMs);
				const now = await lookFor((dets) => reacquire(dets, prev.cls, prev));
				if (!now) {
					return false;
				}

				const moved = before.x - centre(now).x;
				ref = now;
				if (Math.abs(moved) >= 10) {
					gain = counts / moved;
					return true;
				}

				counts *= 3;
			}

			return false;
		};

		// 1. Find it: look; if it isn't in view, turn about half a view at a time to search
		let dets = await look();
		target = pick(dets, cls, opts.near, pickScore) ?? pick(await look(), cls, opts.near, pickScore);
		if (!target && gain === undefined) {
			const anything = dets.filter((d) => d.score >= pickScore).sort((p, q) => (q.w * q.h) - (p.w * p.h))[0];
			if (anything) {
				await calibrate(anything);
			}
		}

		// A sweep of half a view at a time covers a full turn in 12 or so; with no turn rate yet,
		// small steps, and the rate is measured on the first thing that comes into view
		let sweep = 0;
		while (!target && sweep < (gain === undefined ? 40 : 14)) {
			await deps.turn(gain === undefined ? 40 : Math.round(gain * view.w * 0.5), 0);
			searched++;
			sweep++;
			await deps.sleep(settleMs + 40);
			dets = await look();
			target = pick(dets, cls, undefined, pickScore) ?? pick(await look(), cls, undefined, pickScore);
			if (!target && gain === undefined) {
				const anything = dets.filter((d) => d.score >= pickScore).sort((p, q) => (q.w * q.h) - (p.w * p.h))[0];
				if (anything && await calibrate(anything)) {
					// Now in half-view steps: a full turn's worth from here
					sweep = 0;
				}
			}
		}

		deps.trace?.({phase: 'found', target: target && [Math.round(target.x), Math.round(target.y), Math.round(target.w), Math.round(target.h)], searched, gain});
		if (!target) {
			return result(false, `no ${cls} in view, even after turning around`);
		}

		// 2. The turn rate, if still unknown: measured on the target itself
		if (gain === undefined) {
			const ok = await calibrate(target);
			target = await lookFor((d) => reacquire(d, cls, target!)) ?? target;
			if (!ok || gain === undefined) {
				return result(false, 'could not measure how far the camera turns (the target did not move on screen when turning)');
			}
		}

		const g = gain;
		// 3. Walk: centre it horizontally, keep it a little below the middle, hold forward, until close
		let cur: Detection = target;
		let lost = 0;
		let jumped = false;
		let expected: Box = cur;
		let slack = 0;
		let progressAt = deps.now();
		let progressDist = Number.POSITIVE_INFINITY;
		let progressHeight = cur.h;
		while (deps.now() - t0 < timeoutMs) {
			if (lost === 0 && arrived(cur)) {
				await press(keys.forward, false);
				return result(true);
			}

			const c = centre(cur);
			const ex = c.x - (view.w / 2);
			const ey = c.y - (view.h * 0.58);
			let waitMs = 15;
			if (lost === 0) {
				// Steer only on a fresh sighting (turning on a stale box keeps turning past the target),
				// proportional and damped; the prediction of where the turn moves it stands until it's seen
				expected = cur;
				slack = 0;
				const dx = Math.round(ex * 0.5 * g);
				const dy = Math.round(ey * 0.5 * Math.abs(g));
				if (dx !== 0 || dy !== 0) {
					await deps.turn(dx, dy);
					const sx = -dx / g;
					const sy = -dy / Math.abs(g);
					expected = {...cur, x: cur.x + sx, y: cur.y + sy};
					// The turn rate is measured roughly: allow for the prediction being well off
					slack = 0.5 * Math.hypot(sx, sy);
					if (Math.hypot(sx, sy) > 12) {
						// Let the screen catch up before trusting the next frame
						waitMs = settleMs;
					}
				}
			}

			const facing = lost === 0 && Math.abs(ex) < view.w * 0.3;
			const near = lastDistance !== undefined && lastDistance < stopAt * 2;
			if (facing && near) {
				// Close: short taps, looking after each, so the last step doesn't carry it past
				await press(keys.forward, true);
				await deps.sleep(70);
				await press(keys.forward, false);
			} else {
				// Walk while roughly facing it; turn in place when it's far off to the side or unseen
				await press(keys.forward, facing);
			}

			// Stalled? Progress is the distance falling (or the box growing, without a distance fit)
			const dist = estimate(cur);
			const progressed = dist === undefined ? cur.h > progressHeight * 1.08 : dist < progressDist - 0.6;
			if (progressed) {
				progressAt = deps.now();
				progressDist = dist ?? progressDist;
				progressHeight = cur.h;
			} else if (facing && deps.now() - progressAt > 1500) {
				if (sidesteps >= 4) {
					return result(false, 'blocked: walking toward it makes no progress, even after stepping aside');
				}

				// Step aside, alternating sides (forward released: a game that doesn't slide along walls
				// would hold the character against it), then carry on
				const side = sidesteps % 2 === 0 ? keys.right : keys.left;
				await press(keys.forward, false);
				await press(side, true);
				await deps.sleep(450 + (sidesteps * 150));
				await press(side, false);
				sidesteps++;
				jumped = true;
				progressAt = deps.now();
				waitMs = settleMs;
			}

			await deps.sleep(waitMs);
			dets = await look();
			// Where the turn should have moved it, or (a frame from before the turn) where it was. After a
			// few misses, a wider window around it (it may have moved on); after a sidestep (the whole
			// view shifts), whatever looks most like it. Never a different one far away.
			const prev = cur;
			const next = track(dets, cls, expected, slack) ?? track(dets, cls, prev)
				?? (lost >= 2 ? track(dets, cls, expected, slack + (view.w * 0.12)) : undefined)
				?? (jumped ? reacquire(dets.filter((d) => d.score >= pickScore), cls, prev) : undefined);
			deps.trace?.({
				t: Math.round(deps.now() - t0), seen: dets.filter((d) => d.cls === cls).map((d) => [Math.round(d.x), Math.round(d.y), Math.round(d.w), Math.round(d.h)]), expected: [Math.round(expected.x), Math.round(expected.y)], slack: Math.round(slack), hit: Boolean(next), lost, dist: lastDistance && Math.round(lastDistance * 10) / 10,
			});
			if (next) {
				cur = next;
				target = next;
				lost = 0;
				jumped = false;
			} else if (++lost >= 8) {
				await press(keys.forward, false);
				return result(false, `lost sight of the ${cls}`);
			}
		}

		return result(false, `timed out after ${Math.round(timeoutMs / 1000)} s`);
	} finally {
		for (const k of [...held]) {
			await deps.key(k, false);
		}
	}
}
