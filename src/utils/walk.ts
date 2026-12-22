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
import {overlap, type Detection} from './detector.js';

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
	/** Called when the detector has just lost what it was following: the frame is one to learn from. */
	snapshot?: (() => void) | undefined;
};

export type WalkOptions = {
	cls: string;
	/** View size in points. */
	view: {w: number; h: number};
	/** Pick the detection nearest this view point (else the nearest object). */
	near?: {x: number; y: number} | undefined;
	/**
	 * With `near`: if no `cls` is there, walk toward that spot instead (a gap, a street, where the
	 * target probably is), looking for one on the way, for up to `towardMs` (default 5000).
	 */
	toward?: boolean;
	towardMs?: number;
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

		// Not much smaller (close up, it can grow fast): a small lookalike such as a pointer is not it
		const size = Math.max(d.w, d.h) / Math.max(prev.w, prev.h);
		if (size < 0.5 || size > 3) {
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

/** What the model should do after a walk that fell short, by why it did and whether one is in view. */
export function walkAdvice(reason: string | undefined, cls: string, inView: boolean): string {
	if (reason?.includes('blocked')) {
		return 'something is in the way: turn so the way round is clear (a screenshot shows it), then walk_to again';
	}

	if (reason?.endsWith('right ahead')) {
		return `the ${cls} is probably within reach, hidden by the game's own prompt over it: press the key to use it (a screenshot shows the prompt), or step forward a little and look again`;
	}

	if (inView) {
		return `a ${cls} is in view: walk_to again (with coordinate on it to pick that one)`;
	}

	return `the detector can miss a far or partly hidden ${cls}: if a screenshot shows it, or where it probably is (down a street, past a building), call walk_to again with coordinate at that spot; it walks toward it looking every frame. Better than turning and holding keys by hand`;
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

	// The game's own interface (a pointer, an icon) can look like the target. It stays put on screen
	// when the view turns and the world doesn't: a box in the same place just before and just after a
	// turn that should have moved it by more than its size, twice, is ignored from then on
	const hud: (Box & {cls: string; n: number})[] = [];
	const isHud = (d: Detection) => hud.some((h) => h.n >= 2 && h.cls === d.cls && overlap(h, d) > 0.5);
	// Seen to stay put once: not trusted enough to hide, but not taken for the target either
	const maybeHud = (d: Detection) => hud.some((h) => h.cls === d.cls && overlap(h, d) > 0.5);
	// The frames since the last turn, and the check of the frames after it
	let recent: Detection[][] = [];
	let check: {before: Detection[]; shift: number; frames: number; counted: Set<object>} | undefined;
	// How far the view has been pitched in all (counts), to level it again
	let pitched = 0;
	// How far turns have turned the view sideways in all (counts)
	let turned = 0;
	const turn = async (dx: number, dy: number) => {
		await deps.turn(dx, dy);
		pitched += dy;
		turned += dx;
		const shift = gain ? Math.hypot(dx, dy) / Math.abs(gain) : Math.hypot(dx, dy) * 2;
		check = {
			before: recent.flat(), shift, frames: 3, counted: new Set(),
		};
		recent = [];
	};

	const look = async () => {
		frames++;
		const dets = await deps.look();
		if (check) {
			for (const d of dets) {
				if (check.shift > Math.max(d.w, d.h) * 1.5 && check.before.some((b) => b.cls === d.cls && overlap(b, d) > 0.7)) {
					let h = hud.find((x) => x.cls === d.cls && overlap(x, d) > 0.5);
					if (!h) {
						h = {
							cls: d.cls, x: d.x, y: d.y, w: d.w, h: d.h, n: 0,
						};
						hud.push(h);
					}

					if (!check.counted.has(h)) {
						check.counted.add(h);
						h.n++;
					}
				}
			}

			if (--check.frames <= 0) {
				check = undefined;
			}
		}

		recent = [...recent.slice(-2), dets];
		return dets.filter((d) => !isHud(d));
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

		if (ref && !cutSide && !cutTop) {
			return ref.dist * ref.w / d.w;
		}

		// Never seen whole (it was close from the start): the detector's own estimate, by width
		return cutSide ? undefined : deps.distance(d);
	};

	const arrived = (d: Detection): boolean => {
		// Filling the view: there, whatever the estimate (cut off at the top and bottom, or nearly as
		// wide as the view, it can't be measured; a tall thing merely reaching from top to bottom can)
		if ((d.y <= view.h * 0.03 && d.y + d.h >= view.h * 0.97) || d.w >= view.w * 0.85) {
			return true;
		}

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
		// The thing calibrate last saw, where it is now
		let calibrated: Detection | undefined;
		const calibrate = async (ref0: Detection): Promise<boolean> => {
			let ref = ref0;
			// Toward its side of the view, so the turn brings it toward the middle, not out of view
			// (assuming +counts turns right, which is usual; if not, the measured rate is negative)
			let counts = centre(ref0).x < view.w / 2 ? -8 : 8;
			for (let i = 0; i < 6; i++) {
				const prev = ref;
				const before = centre(prev);
				await turn(counts, 0);
				await deps.sleep(settleMs);
				// A level turn moves things sideways only: the same thing is at the same height on screen
				const level = (x: Detection) => !maybeHud(x) && Math.abs(centre(x).y - before.y) < Math.max(20, prev.h);
				const now = await lookFor((dets) => reacquire(dets.filter(level), prev.cls, prev));
				if (!now) {
					return false;
				}

				const moved = before.x - centre(now).x;
				ref = now;
				calibrated = now;
				// A rate far outside any game's (a frame from before the turn, or a different thing matched)
				// isn't kept: turn more and measure again
				if (Math.abs(moved) >= 10 && Math.abs(counts / moved) >= 0.01 && Math.abs(counts / moved) <= 2) {
					gain = counts / moved;
					return true;
				}

				counts *= 3;
			}

			return false;
		};

		// 1. Find it: look; if it isn't in view, turn about half a view at a time to search
		let dets = await look();
		// With a spot to walk toward, only one near that spot is "it" (else: the one nearest the spot)
		const nearSpot = (d: Detection | undefined) => !opts.toward || !opts.near || !d
			? d
			: (Math.hypot(centre(d).x - opts.near.x, centre(d).y - opts.near.y) < view.w * 0.15 ? d : undefined);
		target = nearSpot(pick(dets, cls, opts.near, pickScore)) ?? nearSpot(pick(await look(), cls, opts.near, pickScore));
		if (!target && opts.toward && opts.near) {
			// Nothing there: head for the spot, holding forward and looking every frame, and take the first
			// one that comes into sight
			if (gain === undefined) {
				const anything = dets.filter((d) => d.score >= pickScore).sort((p, q) => (q.w * q.h) - (p.w * p.h))[0];
				if (!anything || !await calibrate(anything)) {
					return result(false, 'could not measure how far the camera turns (nothing in view to measure it on); turn toward the spot first');
				}
			}

			// Calibrating turned the view a little: the spot moved by as much
			const spotX = opts.near.x - (turned / gain!);
			await turn(Math.round((spotX - (view.w / 2)) * gain!), 0);
			await deps.sleep(settleMs);
			const until = deps.now() + (opts.towardMs ?? 5000);
			while (!target && deps.now() < until) {
				await press(keys.forward, true);
				target = pick(await look(), cls, undefined, pickScore);
			}

			await press(keys.forward, false);
			deps.trace?.({phase: 'toward', found: Boolean(target)});
			if (!target) {
				return result(false, `walked toward the spot for ${Math.round((opts.towardMs ?? 5000) / 1000)} s and no ${cls} came into sight; look again`);
			}
		}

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
			await turn(gain === undefined ? 40 : Math.round(gain * view.w * 0.5), 0);
			searched++;
			sweep++;
			await deps.sleep(settleMs + 40);
			dets = await look();
			target = pick(dets, cls, undefined, pickScore) ?? pick(await look(), cls, undefined, pickScore);
			if (target) {
				// A frame taken while the turn was still reaching the screen puts it in the wrong place:
				// confirm on a settled frame, where it is now
				await deps.sleep(settleMs);
				const seen = target;
				target = await lookFor((d) => reacquire(d.filter((x) => x.score >= pickScore), cls, seen), 2);
			}

			if (!target && gain === undefined) {
				const anything = dets.filter((d) => d.score >= pickScore).sort((p, q) => (q.w * q.h) - (p.w * p.h))[0];
				if (anything && await calibrate(anything)) {
					// Now in half-view steps: a full turn's worth from here
					sweep = 0;
				}
			}
		}

		// Nothing sure anywhere: far things score low. Once more around, taking a weaker sighting that
		// is there again, in the same place, on a second look (and is no part of the game's interface)
		if (!target && gain !== undefined && pickScore > 0.3) {
			for (let i = 0; !target && i < 14; i++) {
				await turn(Math.round(gain * view.w * 0.5), 0);
				searched++;
				await deps.sleep(settleMs + 40);
				const weak = pick((await look()).filter((d) => !maybeHud(d)), cls, undefined, 0.3);
				if (weak) {
					await deps.sleep(30);
					target = (await look()).find((d) => d.cls === cls && overlap(d, weak) > 0.5 && !maybeHud(d));
				}
			}
		}

		deps.trace?.({
			phase: 'found', target: target && [Math.round(target.x), Math.round(target.y), Math.round(target.w), Math.round(target.h)], searched, gain,
		});
		if (!target) {
			return result(false, `no ${cls} in view, even after turning around`);
		}

		// Already there?
		if (arrived(target)) {
			return result(true);
		}

		// 2. The turn rate, if still unknown: measured on the target itself
		if (gain === undefined) {
			const ok = await calibrate(target);
			// Where calibration last saw it, followed by position (by size alone, a lookalike could pass)
			const last = calibrated ?? target;
			target = await lookFor((d) => track(d.filter((x) => !maybeHud(x)), cls, last)) ?? last;
			if (!ok || gain === undefined) {
				return result(false, 'could not measure how far the camera turns (the target did not move on screen when turning)');
			}
		}

		let g = gain;
		// The rate the walk started with: a turn back lowers it, but only so far, and only for this walk
		const g0 = gain;
		// The last steering turn, its counts and the on-screen shift it was predicted to make
		let lastTurn: {dx: number; dy: number; sx: number; from: number} | undefined;
		let undone = false;
		// Whether this stall has been checked for following the game's interface
		let stallTested = false;
		// 3. Walk: centre it horizontally, keep it a little below the middle, hold forward, until close
		let cur: Detection = target;
		let lost = 0;
		let jumped = false;
		let expected: Box = cur;
		let slack = 0;
		// Its motion on screen besides what turns do (points per ms): walking toward something moves it
		// down and outward, and it may move itself. Predicts where it is, through missed frames too
		let vel = {x: 0, y: 0};
		let seenAt = deps.now();
		let progressAt = deps.now();
		let progressDist = Number.POSITIVE_INFINITY;
		let progressHeight = cur.h;
		// Nearly there and low in the view: losing it now means it went under the camera
		// (its biggest whole box: the last one may be cut off by the bottom edge already)
		let tallest = 0;
		const closeBelow = (d: Detection) => d.y + d.h >= view.h * 0.75 && (lastDistance === undefined
			? opts.stopHeight !== undefined && tallest / view.h >= opts.stopHeight * 0.6
			: lastDistance <= stopAt * 1.6);
		// Without a distance fit: big and centred when it went, so probably within reach
		const closeAhead = (d: Detection) => lastDistance === undefined && opts.stopHeight !== undefined
			&& tallest / view.h >= opts.stopHeight * 0.3 && Math.abs(centre(d).x - (view.w / 2)) < view.w * 0.2;
		// Times a lost target has been looked for before giving up
		let recoveries = 0;
		// Lost for good by the frames: look for it once more where it most likely went. Far ahead, it
		// dropped out of the detector (far things score low and flicker): walk on toward where it was,
		// looking every frame. Close or at a side, the character walked past it, or it went off that
		// side: turn that way a quarter view at a time and look
		const recover = async (last: Detection): Promise<Detection | undefined> => {
			const lc = centre(last);
			const side = lc.x - (view.w / 2);
			const far = lastDistance === undefined || lastDistance > stopAt * 3;
			if (far && Math.abs(side) < view.w * 0.25) {
				const until = deps.now() + 2500;
				while (deps.now() < until) {
					await press(keys.forward, true);
					const world = (await look()).filter((d) => !maybeHud(d));
					const found = track(world, cls, last, view.w * 0.25) ?? pick(world, cls, lc, pickScore);
					if (found) {
						return found;
					}
				}

				await press(keys.forward, false);
				return undefined;
			}

			await press(keys.forward, false);
			// Toward the side it was on or moving to; failing that, the other way (back past the start)
			const dir = Math.abs(side) > view.w * 0.1 ? Math.sign(side) : (vel.x < 0 ? -1 : 1);
			for (const [steps, way] of [[3, dir], [6, -dir]] as const) {
				for (let i = 0; i < steps; i++) {
					await turn(Math.round(way * g * view.w * 0.25), 0);
					searched++;
					await deps.sleep(settleMs + 40);
					const found = await lookFor((dets) => pick(dets.filter((d) => !maybeHud(d)), cls, {x: view.w / 2, y: view.h / 2}, pickScore), 2);
					if (found) {
						return found;
					}
				}
			}

			return undefined;
		};

		while (deps.now() - t0 < timeoutMs) {
			if (lost === 0 && arrived(cur)) {
				await press(keys.forward, false);
				return result(true);
			}

			const c = centre(cur);
			const ex = c.x - (view.w / 2);
			const ey = c.y - (view.h * 0.58);
			// A look waits for a frame newer than itself anyway (with a frame stream, a few ms)
			let waitMs = 0;
			if (lost === 0) {
				// Steer only on a fresh sighting (turning on a stale box keeps turning past the target),
				// proportional and damped; the prediction of where the turn moves it stands until it's seen
				expected = cur;
				slack = 0;
				const dx = Math.round(ex * 0.5 * g);
				const dy = Math.round(ey * 0.5 * Math.abs(g));
				if (dx !== 0 || dy !== 0) {
					await turn(dx, dy);
					const sx = -dx / g;
					const sy = -dy / Math.abs(g);
					lastTurn = {
						dx, dy, sx, from: c.x,
					};
					undone = false;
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
				stallTested = false;
				progressDist = dist ?? progressDist;
				progressHeight = cur.h;
			} else if (facing && deps.now() - progressAt > 1500 && !stallTested) {
				// Stalled on something: is it in the world at all? Turn by a few of its widths and look. If it
				// stayed put, it's the game's interface: drop it and pick the target again
				stallTested = true;
				const was = cur;
				await press(keys.forward, false);
				const tdx = Math.round(Math.max(cur.w, cur.h, 30) * 3 * g);
				await turn(tdx, 0);
				await deps.sleep(settleMs);
				// A few frames: the detector may miss it in one
				const stayed = await lookFor((dets) => dets.find((d) => d.cls === cls && overlap(d, was) > 0.7));
				await turn(-tdx, 0);
				await deps.sleep(settleMs);
				if (stayed) {
					hud.push({
						cls, x: cur.x, y: cur.y, w: cur.w, h: cur.h, n: 2,
					});
					// Following that pitched the view to it: level the view as it was at the start
					if (pitched !== 0) {
						await turn(0, -pitched);
						await deps.sleep(settleMs);
					}

					let again = pick(await look(), cls, undefined, pickScore);
					// Out of view by now, perhaps: look around for it
					for (let i = 0; !again && i < 14; i++) {
						await turn(Math.round(g * view.w * 0.5), 0);
						searched++;
						await deps.sleep(settleMs + 40);
						again = pick(await look(), cls, undefined, pickScore);
					}

					if (!again) {
						return result(false, `lost sight of the ${cls} (what it was following is part of the game's interface)`);
					}

					cur = again;
					target = again;
					expected = again;
					slack = 0;
				}

				progressAt = deps.now();
				continue;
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
				stallTested = false;
				jumped = true;
				progressAt = deps.now();
				waitMs = settleMs;
			}

			await deps.sleep(waitMs);
			dets = await look();
			// Something that has stayed put on screen once is only taken when nothing else will do
			const world = dets.filter((d) => !maybeHud(d));
			// Where the turn should have moved it, or (a frame from before the turn) where it was. After a
			// few misses, a wider window around it (it may have moved on); after a sidestep (the whole
			// view shifts), whatever looks most like it. Never a different one far away.
			const prev = cur;
			// Where its motion says it is now, with more room the longer since it was seen
			const dt = deps.now() - seenAt;
			const pred = {...expected, x: expected.x + (vel.x * dt), y: expected.y + (vel.y * dt)};
			const room = slack + (Math.hypot(vel.x, vel.y) * dt * 0.5) + (lost > 0 ? dt / 1000 * view.w * 0.15 : 0);
			const next = track(world, cls, pred, room) ?? track(world, cls, expected, slack) ?? track(world, cls, prev)
				?? (lost >= 2 ? track(world, cls, pred, room + (view.w * 0.12)) : undefined)
				?? (jumped ? reacquire(dets.filter((d) => d.score >= pickScore && !maybeHud(d)), cls, prev) : undefined);
			deps.trace?.({
				t: Math.round(deps.now() - t0), seen: dets.filter((d) => d.cls === cls).map((d) => [Math.round(d.x), Math.round(d.y), Math.round(d.w), Math.round(d.h)]), expected: [Math.round(pred.x), Math.round(pred.y)], slack: Math.round(room), hit: Boolean(next), lost, hud: hud.map((h) => [Math.round(h.x), Math.round(h.y), h.n]), dist: lastDistance && Math.round(lastDistance * 10) / 10,
			});
			if (next && lastTurn && lost === 0 && Math.abs(lastTurn.sx) >= 40) {
				// Measure the turn rate again on what the turn actually did (the first measure is rough,
				// and away from the middle a view moves more per degree): blend it in, within reason
				const moved = centre(next).x - lastTurn.from;
				const ratio = moved / lastTurn.sx;
				if (ratio > 0.4 && ratio < 2.5) {
					g = (g * 0.5) + ((g / ratio) * 0.5);
					gain = g;
				}
			}

			if (next && !jumped && dt > 0 && dt < 600) {
				// Its own motion: where it is against where the turns alone would have put it
				const mx = (centre(next).x - centre(expected).x) / dt;
				const my = (centre(next).y - centre(expected).y) / dt;
				const cap = view.w / 1000;
				vel = {
					x: Math.max(-cap, Math.min(cap, (vel.x * 0.6) + (mx * 0.4))),
					y: Math.max(-cap, Math.min(cap, (vel.y * 0.6) + (my * 0.4))),
				};
			} else if (next) {
				vel = {x: 0, y: 0};
			}

			if ((!next && (lost === 1 || lost === 5 || lost === 12)) || (next && next.score < 0.45)) {
				// Missed twice running (and while it stays missed), or barely seen: worth labelling and training on
				deps.snapshot?.();
			}

			if (next) {
				if (next.y + next.h < view.h * 0.97) {
					tallest = Math.max(tallest, next.h);
				}

				seenAt = deps.now();
				lastTurn = undefined;
				cur = next;
				target = next;
				lost = 0;
				jumped = false;
			} else if (++lost >= 3 && deps.now() - seenAt >= 350 && closeBelow(cur)) {
				// Gone off the bottom of the view while nearly there: walked up to it (a small thing passes
				// under the camera before its box gets as big as stopHeight asks)
				await press(keys.forward, false);
				deps.trace?.({phase: 'arrived-below'});
				return result(true);
			} else if (lost >= 3 && deps.now() - seenAt >= 350 && closeAhead(cur)) {
				// Gone right ahead, big, with no distance to go by: a game often covers a thing in reach with
				// its own prompt ("E Pick up"). Stop here; walking on would go past it
				await press(keys.forward, false);
				deps.trace?.({phase: 'lost-ahead'});
				return result(false, `lost sight of the ${cls} right ahead`);
			} else if (lost >= 3 && deps.now() - seenAt >= 350 && lastTurn && !undone) {
				// (by time as well as frames: frames can come every few ms, and a game shows a turn ~0.1 s late)
				// Gone right after a turn: the turn carried it out of view. Turn back and look there
				await press(keys.forward, false);
				await turn(-lastTurn.dx, -lastTurn.dy);
				await deps.sleep(settleMs);
				undone = true;
				expected = prev;
				slack = view.w * 0.15;
				g = Math.sign(g) * Math.max(Math.abs(g) * 0.6, Math.abs(g0) * 0.6);
			} else if (lost >= 8 && deps.now() - seenAt >= 1200) {
				const again = recoveries < 2 ? await recover(cur) : undefined;
				recoveries++;
				deps.trace?.({phase: 'recover', found: Boolean(again)});
				if (!again) {
					await press(keys.forward, false);
					return result(false, `lost sight of the ${cls}`);
				}

				cur = again;
				target = again;
				expected = again;
				slack = 0;
				vel = {x: 0, y: 0};
				seenAt = deps.now();
				progressAt = deps.now();
				lastTurn = undefined;
				lost = 0;
				jumped = true;
			}
		}

		return result(false, `timed out after ${Math.round(timeoutMs / 1000)} s`);
	} finally {
		for (const k of [...held]) {
			await deps.key(k, false);
		}
	}
}
