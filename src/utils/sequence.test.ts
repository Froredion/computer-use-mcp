import {describe, it, expect} from 'vitest';
import {Key} from '@nut-tree-fork/nut-js';
import {
	compileSequence, playSequence, sequenceSchema, type Clock, type InputBackend, type SeqOp, type Sequence,
} from './sequence.js';
import {encodeForMac, playOnMac} from './sequenceMac.js';

// A 1464x823 screenshot of a 1464x823 logical screen, like the dev Mac (scale 1), and a 2x one
const space = {scale: 1, width: 1464, height: 823};
const space2x = {scale: 2, width: 2928, height: 1646};

const compile = (tracks: Sequence['tracks'], s = space) => compileSequence(sequenceSchema.parse({tracks}), s);
const brief = (op: SeqOp) => {
	if (op.kind === 'key') {
		return `${Key[op.key]} ${op.down ? 'down' : 'up'}`;
	}

	return op.kind === 'button' ? `${op.button} ${op.down ? 'down' : 'up'}` : op.kind;
};

describe('compileSequence', () => {
	it('runs tracks in parallel from t=0 and steps within a track back to back', () => {
		const {events, durationMs} = compile([
			[{action: 'hold_key', text: 'w', duration: 2}, {action: 'key', text: 'space'}],
			[{action: 'wait', duration: 0.5}, {action: 'mouse_down', button: 'right'}, {action: 'wait', duration: 1}, {action: 'mouse_up', button: 'right'}],
		]);
		expect(events.map((e) => [e.t, brief(e.op)])).toEqual([
			[0, 'W down'],
			[500, 'right down'],
			[1500, 'right up'],
			[2000, 'W up'],
			[2000, 'Space down'],
			[2030, 'Space up'],
		]);
		expect(durationMs).toBe(2030);
	});

	it('sorts by time, keeping track order for simultaneous events', () => {
		const {events} = compile([
			[{action: 'wait', duration: 0.1}, {action: 'key_down', text: 'shift'}],
			[{action: 'wait', duration: 0.1}, {action: 'key_down', text: 'alt'}],
			[{action: 'key_down', text: 'ctrl'}],
		]);
		expect(events.map((e) => [e.t, e.track, brief(e.op)])).toEqual([
			[0, 2, 'LeftControl down'],
			[100, 0, 'LeftShift down'],
			[100, 1, 'LeftAlt down'],
		]);
		for (let i = 1; i < events.length; i++) {
			expect(events[i]!.t).toBeGreaterThanOrEqual(events[i - 1]!.t);
		}
	});

	it('presses combos in order and releases them in reverse', () => {
		const {events} = compile([[{action: 'hold_key', text: 'shift+w', duration: 1}]]);
		expect(events.map((e) => brief(e.op))).toEqual(['LeftShift down', 'W down', 'W up', 'LeftShift up']);
	});

	it('spreads a relative move over its duration in frames whose deltas sum to the offset, scaled to logical pixels', () => {
		const {events, durationMs} = compile([[{action: 'mouse_move_relative', offset: [150, -20], duration: 1}]], space2x);
		const rel = events.map((e) => e.op).filter((op) => op.kind === 'rel');
		expect(rel.length).toBe(63);
		expect(rel.reduce((s, op) => s + op.dx, 0)).toBe(300);
		expect(rel.reduce((s, op) => s + op.dy, 0)).toBe(-40);
		expect(events.at(-1)!.t).toBe(1000);
		expect(durationMs).toBe(1000);
	});

	it('drags: press, hold, eased glide to the target, hold, release, all within the duration', () => {
		const {events, durationMs} = compile([[{
			action: 'drag', button: 'right', start_coordinate: [200, 700], coordinate: [300, 700], duration: 1,
		}]]);
		expect(durationMs).toBe(1000);
		const kinds = events.map((e) => brief(e.op));
		expect(kinds[0]).toBe('move');
		expect(kinds.indexOf('right down')).toBeLessThan(kinds.indexOf('right up'));
		expect(events.find((e) => brief(e.op) === 'right up')!.t).toBe(1000);
		const glide = events.filter((e) => e.op.kind === 'move' && e.t > 0);
		expect(glide[0]!.t).toBeGreaterThanOrEqual(80);
		expect(glide.at(-1)!.t).toBe(920);
		expect(glide.at(-1)!.op).toMatchObject({x: 300, y: 700, e: 1});
	});

	it('rejects out-of-bounds coordinates, naming the step, in screenshot space', () => {
		expect(() => compile([[{action: 'wait', duration: 1}], [{action: 'click'}, {action: 'click', coordinate: [1500, 100]}]]))
			.toThrow('tracks[1][1] (click) coordinate (1500, 100) is outside the screenshot bounds of 1464x823');
	});

	it('rejects bad steps before anything runs', () => {
		expect(() => compile([[{action: 'hold_key', text: 'w'}]])).toThrow('tracks[0][0] (hold_key): duration');
		expect(() => compile([[{action: 'key', text: 'notakey'}]])).toThrow('Invalid key: notakey');
		expect(() => compile([[{action: 'mouse_move'}]])).toThrow('coordinate is required');
		expect(() => compile([[{action: 'scroll', text: 'sideways'}]])).toThrow('direction');
		expect(() => compile([[{action: 'wait', duration: 0}]])).toThrow('duration');
		expect(() => sequenceSchema.parse({tracks: [[{action: 'fly'}]]})).toThrow();
		expect(() => sequenceSchema.parse({tracks: [[{action: 'wait', duration: 1, bogus: 1}]]})).toThrow();
	});

	it('caps the total duration and step count', () => {
		expect(() => compile([[{action: 'wait', duration: 40}, {action: 'wait', duration: 30}]])).toThrow('at most 60s');
		const many = Array.from({length: 1001}, () => ({action: 'wait' as const, duration: 0.01}));
		expect(() => compile([many])).toThrow('at most 1000 steps');
	});

	it('scrolls by pixels, optionally spread over a duration', () => {
		const once = compile([[{action: 'scroll', text: 'up:120'}]]).events.map((e) => e.op);
		expect(once).toEqual([{kind: 'scroll', dx: 0, dy: -120}]);
		const spread = compile([[{action: 'scroll', text: 'down', duration: 0.32}]]).events.map((e) => e.op);
		expect(spread.length).toBe(20);
		expect(spread.reduce((s, op) => s + (op.kind === 'scroll' ? op.dy : 0), 0)).toBe(300);
	});
});

/** A fake clock that jumps straight to each wake-up time, and a backend that records calls. */
function harness(failOn?: string) {
	let time = 0;
	const clock: Clock = {
		now: () => time,
		async sleep(ms) {
			time += ms;
		},
	};
	const calls: string[] = [];
	const record = async (call: string) => {
		calls.push(call);
		if (call === failOn) {
			throw new Error(`boom at ${call}`);
		}
	};

	const backend: InputBackend = {
		position: async () => ({x: 100, y: 100}),
		moveTo: async (x, y) => record(`move ${x},${y}`),
		key: async (key, down) => record(`${Key[key]} ${down ? 'down' : 'up'}`),
		char: async (char, down) => record(`char ${char} ${down ? 'down' : 'up'}`),
		button: async (button, down) => record(`${button} ${down ? 'down' : 'up'}`),
		scroll: async (dx, dy) => record(`scroll ${dx},${dy}`),
	};
	return {clock, backend, calls};
}

describe('playSequence', () => {
	it('plays events at their times and releases anything still held at the end', async () => {
		const {clock, backend, calls} = harness();
		const result = await playSequence(compile([
			[{action: 'key_down', text: 'shift'}, {action: 'wait', duration: 1}],
			[{action: 'mouse_down', button: 'right'}, {action: 'mouse_move_relative', offset: [32, 0], duration: 0.032}],
		]), backend, clock);
		expect(calls).toEqual(['LeftShift down', 'right down', 'move 116,100', 'move 132,100', 'LeftShift up', 'right up']);
		expect(result).toMatchObject({
			planned_ms: 1000, actual_ms: 1000, max_drift_ms: 0, released_at_end: ['LeftShift', 'right button'],
		});
	});

	it('glides absolute moves from wherever the cursor is when the move starts', async () => {
		const {clock, backend, calls} = harness();
		await playSequence(compile([[
			{action: 'mouse_move_relative', offset: [50, 0], duration: 0},
			{action: 'mouse_move', coordinate: [250, 100], duration: 0.032},
		]]), backend, clock);
		// Starts from 150 (after the relative move), not the 100 the cursor was at when the sequence began
		expect(calls).toEqual(['move 150,100', 'move 200,100', 'move 250,100']);
	});

	it('releases held keys and buttons when the backend throws partway, then rethrows', async () => {
		const {clock, backend, calls} = harness('char a down');
		await expect(playSequence(compile([
			[{action: 'key_down', text: 'shift'}, {action: 'mouse_down', button: 'left'}, {action: 'wait', duration: 0.1}, {action: 'type', text: 'a'}],
		]), backend, clock)).rejects.toThrow('boom at char a down');
		expect(calls).toEqual(['LeftShift down', 'left down', 'char a down', 'LeftShift up', 'left up']);
	});
});

describe('playOnMac', () => {
	const compiled = compile([[{action: 'key_down', text: 'shift+w'}, {action: 'mouse_down', button: 'right'}, {action: 'wait', duration: 0.1}]]);

	it('encodes keys as macOS keycodes and refuses keys macOS has none for', () => {
		const encoded = encodeForMac(compiled);
		expect(encoded.keyCodes).toEqual([56, 13]);
		expect(encoded.buttons).toEqual(['right']);
		expect(() => encodeForMac(compile([[{action: 'key', text: 'f24'}]]))).toThrow('can\'t send F24 on macOS');
	});

	it('runs the release script for everything the sequence used if the player dies', async () => {
		const runs: {script: string; arg: string}[] = [];
		const run = async (script: string, arg: string) => {
			runs.push({script, arg});
			if (runs.length === 1) {
				throw new Error('player crashed');
			}

			return 'ok';
		};

		await expect(playOnMac(compiled, run)).rejects.toThrow('player crashed');
		expect(runs.length).toBe(2);
		expect(JSON.parse(runs[1]!.arg)).toEqual({keys: [56, 13], buttons: ['right']});
	});

	it('reports the player\'s timing, naming released keys', async () => {
		const run = async () => JSON.stringify({
			actual: 100.44, sent: 3, maxDrift: 0.71, avgDrift: 0.2, released: [13, 56, 'right'],
		});
		expect(await playOnMac(compiled, run)).toEqual({
			ok: true, planned_ms: 100, actual_ms: 100.4, events_sent: 3, max_drift_ms: 0.7, avg_drift_ms: 0.2, released_at_end: ['W', 'LeftShift', 'right button'],
		});
	});
});
