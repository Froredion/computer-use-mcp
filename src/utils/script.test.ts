import {describe, it, expect} from 'vitest';
import {
	colorsMatch, runScript, validateScript, type ResolvedStep, type ScriptDeps,
} from './script.js';

const space = {scale: 1, width: 1464, height: 823};
const space2x = {scale: 2, width: 2928, height: 1646};

const v = (script: unknown, s = space) => validateScript(script, s);
const bad = (script: unknown) => expect(() => v(script));

type Call = {action: string; step: ResolvedStep; timeoutMs: number};

/** Fake deps: records every call; `outputs` answers per action (a value, or a function of the step that may throw). */
function fake(outputs: Record<string, unknown> = {}, opts: {shown?: boolean; hex?: string} = {}) {
	const calls: Call[] = [];
	const released: string[] = [];
	const deps: ScriptDeps = {
		async act(step, timeoutMs) {
			calls.push({action: step.action, step, timeoutMs});
			const out = outputs[step.action];
			return typeof out === 'function' ? (out as (s: ResolvedStep) => unknown)(step) : out;
		},
		async textShown() {
			return opts.shown ?? true;
		},
		async pixelHex() {
			return opts.hex ?? '#3366cc';
		},
		async releaseKey(text) {
			released.push(text);
		},
		async releaseLeftButton() {
			released.push('left');
		},
		async failureTree() {
			return 'window "Fixture"\n  button "Save" @10,10 40x20';
		},
		async screenshot() {
			return {data: 'abc', mimeType: 'image/jpeg'};
		},
		now: () => performance.now(),
	};
	return {deps, calls, released};
}

const findOut = (center: [number, number], extra: Record<string, unknown> = {}) => ({
	matches: [{
		source: 'ax', text: 'Learn more', role: 'link', match: 'exact', confidence: 1, center, box: [0, 0, 1, 1], ...extra,
	}],
	searched: ['ax'],
	app: 'Google Chrome',
	ms: 12,
});

describe('validateScript', () => {
	it('accepts a typical script and notes that it uses perception', () => {
		const r = v([
			{action: 'key', text: 'cmd+l'},
			{action: 'type', text: 'example.com\n'},
			{action: 'wait_for', text: 'Learn more', timeout: 15},
			{action: 'find', text: 'Learn more', save_as: 'link'},
			{action: 'left_click', coordinate: '$link'},
			{action: 'pixel', coordinate: '$link.center', save_as: 'c'},
			{action: 'assert', pixel: {coordinate: [5, 5], color: '$c'}},
			{action: 'wait', duration: 0.5},
		]);
		expect(r.steps).toHaveLength(8);
		expect(r.usesPerception).toBe(true);
		expect(r.fixedMs).toBe(500);
	});

	it('reports pure input scripts as not needing perception', () => {
		expect(v([{action: 'key', text: 'a'}, {action: 'left_click', coordinate: [10, 10]}]).usesPerception).toBe(false);
	});

	it('rejects unknown actions, unknown fields and empty or oversized scripts, naming the step', () => {
		bad([{action: 'key', text: 'a'}, {action: 'get_screenshot'}]).toThrow(/step 1\.action/);
		bad([{action: 'run_script'}]).toThrow(/step 0/);
		bad([{action: 'key', text: 'a', shell: 'rm -rf /'}]).toThrow(/step 0/);
		bad([]).toThrow(/script/);
		bad(Array.from({length: 201}, () => ({action: 'key', text: 'a'}))).toThrow(/script/);
		expect(v(Array.from({length: 200}, () => ({action: 'key', text: 'a'}))).steps).toHaveLength(200);
	});

	it('requires the fields each action needs', () => {
		bad([{action: 'type'}]).toThrow('step 0 (type): text is required');
		bad([{action: 'hold_key', text: 'w'}]).toThrow('step 0 (hold_key): duration is required');
		bad([{action: 'mouse_move'}]).toThrow(/coordinate is required/);
		bad([{action: 'scroll', coordinate: [1, 1]}]).toThrow(/text is required/);
		bad([{action: 'sequence'}]).toThrow(/tracks is required/);
		bad([{action: 'wait_for'}]).toThrow(/text \(optionally with gone: true\), any: \["A", "B"\] or change is required/);
		bad([{action: 'assert'}]).toThrow(/either text .* or pixel/);
		bad([{action: 'assert', text: 'x', pixel: {coordinate: [1, 1], color: '#000000'}}]).toThrow(/either text/);
	});

	it('checks keys, scroll directions, colours and embedded sequences', () => {
		bad([{action: 'key', text: 'cmd+notakey'}]).toThrow(/step 0 \(key\): invalid key/);
		bad([{action: 'key_down', text: ''}]).toThrow(/text is required|invalid key/);
		bad([{action: 'scroll', coordinate: [1, 1], text: 'sideways'}]).toThrow(/"up", "down"/);
		bad([{action: 'scroll', coordinate: [1, 1], text: 'down:-3'}]).toThrow(/"up", "down"/);
		bad([{action: 'assert', pixel: {coordinate: [1, 1], color: 'red'}}]).toThrow(/#rrggbb/);
		bad([{action: 'sequence', tracks: [[{action: 'hold_key', text: 'w'}]]}]).toThrow(/step 0 \(sequence\): tracks\[0\]\[0\] \(hold_key\): duration/);
		bad([{action: 'sequence', tracks: [[{action: 'click', coordinate: [5000, 1]}]]}]).toThrow(/outside the screenshot bounds/);
	});

	it('checks literal coordinates against the screenshot bounds, including on a 2x screen', () => {
		bad([{action: 'left_click', coordinate: [1464, 10]}]).toThrow(/step 0 \(left_click\): coordinate \(1464, 10\) is outside the screenshot bounds of 1464x823/);
		bad([{action: 'left_click_drag', start_coordinate: [-1, 0], coordinate: [1, 1]}]).toThrow(/start_coordinate/);
		bad([{action: 'assert', pixel: {coordinate: [10, 900], color: '#000000'}}]).toThrow(/pixel\.coordinate/);
		expect(() => v([{action: 'left_click', coordinate: [1463, 822]}], space2x)).not.toThrow();
	});

	it('checks references: saved earlier, the right kind, by a step that can save', () => {
		bad([{action: 'left_click', coordinate: '$link'}]).toThrow(/"\$link", which no earlier step saves/);
		bad([{action: 'left_click', coordinate: '$link'}, {action: 'find', text: 'x', save_as: 'link'}]).toThrow(/step 0/);
		bad([{action: 'pixel', coordinate: [1, 1], save_as: 'c'}, {action: 'left_click', coordinate: '$c'}]).toThrow(/holds a colour/);
		bad([{action: 'find', text: 'x', save_as: 'p'}, {action: 'assert', pixel: {coordinate: [1, 1], color: '$p'}}]).toThrow(/holds a point/);
		bad([{action: 'find', text: 'x', save_as: 'p'}, {action: 'left_click', coordinate: '$p.hex'}]).toThrow(/holds a point/);
		bad([{action: 'left_click', coordinate: 'link'}]).toThrow(/reference like/);
		bad([{action: 'key', text: 'a', save_as: 'k'}]).toThrow(/save_as works on/);
		bad([{action: 'find', text: 'x', save_as: 'p'}, {action: 'find', text: 'y', save_as: 'p'}]).toThrow(/already saved/);
		bad([{
			action: 'wait_for', text: 'x', gone: true, save_as: 'p',
		}]).toThrow(/save_as needs a wait_for that finds text/);
	});

	it('caps the time the script is sure to take', () => {
		bad(Array.from({length: 13}, () => ({action: 'wait', duration: 10}))).toThrow(/add up to 130 s; the limit is 120 s/);
		expect(v(Array.from({length: 12}, () => ({action: 'wait', duration: 10}))).fixedMs).toBe(120_000);
		bad([{action: 'wait', duration: 11}]).toThrow(/step 0\.duration/);
	});
});

describe('runScript', () => {
	it('runs steps in order, resolves references and keeps only data results', async () => {
		const {deps, calls} = fake({
			find: findOut([400, 300], {value: 'https://example.com/'}),
			pixel: {hex: '#ffffff', ms: 3},
			ui_tree: 'app "Chrome"\nwindow "x"',
			left_click: {ok: true},
		});
		const r = await runScript(v([
			{action: 'key', text: 'cmd+l'},
			{action: 'find', text: 'Learn more', save_as: 'link'},
			{action: 'left_click', coordinate: '$link'},
			{action: 'left_click_drag', start_coordinate: '$link.center', coordinate: [10, 10]},
			{action: 'pixel', coordinate: [1, 1]},
			{action: 'ui_tree'},
		]), deps);
		expect(r.ok).toBe(true);
		expect(calls.map((c) => c.action)).toEqual(['key', 'find', 'left_click', 'left_click_drag', 'pixel', 'ui_tree']);
		expect(calls[2]!.step.coordinate).toEqual([400, 300]);
		expect(calls[3]!.step.start_coordinate).toEqual([400, 300]);
		expect(r.steps.map((s) => s.i)).toEqual([0, 1, 2, 3, 4, 5]);
		expect(r.steps[0]!.result).toBeUndefined();
		expect(r.steps[2]!.result).toBeUndefined();
		expect(r.steps[1]!.result).toEqual({
			count: 1, matches: [{
				text: 'Learn more', role: 'link', center: [400, 300], value: 'https://example.com/',
			}],
		});
		expect(r.steps[4]!.result).toEqual({hex: '#ffffff'});
		expect(r.trees).toEqual([{i: 5, text: 'app "Chrome"\nwindow "x"'}]);
		expect(r.released).toBeUndefined();
	});

	it('stops at the first failing step and returns why, with a ui_tree, without running the rest', async () => {
		const {deps, calls} = fake({
			click_text() {
				throw new Error('No element with text "Nope" found');
			},
		});
		const r = await runScript(v([
			{action: 'key', text: 'a'},
			{action: 'click_text', text: 'Nope'},
			{action: 'key', text: 'b'},
		]), deps);
		expect(r).toMatchObject({
			ok: false, failed_step: 1, failed_action: 'click_text', error: 'No element with text "Nope" found', steps_done: 1,
		});
		expect(r.fail_tree).toContain('button "Save"');
		expect(r.fail_screenshot).toBeUndefined();
		expect(calls.map((c) => c.action)).toEqual(['key', 'click_text']);
	});

	it('adds a screenshot on failure only when asked', async () => {
		const {deps} = fake({}, {shown: false});
		const r = await runScript(v([{action: 'assert', text: 'Saved'}]), deps, {onFailScreenshot: true});
		expect(r.fail_screenshot).toEqual({data: 'abc', mimeType: 'image/jpeg'});
	});

	it('notes an optional step\'s failure and carries on', async () => {
		const {deps, calls} = fake({
			click_text() {
				throw new Error('covered');
			},
		});
		const r = await runScript(v([
			{action: 'click_text', text: 'Dismiss', optional: true},
			{action: 'key', text: 'b'},
		]), deps);
		expect(r.ok).toBe(true);
		expect(r.steps[0]).toMatchObject({i: 0, action: 'click_text', skipped: 'covered'});
		expect(calls.map((c) => c.action)).toEqual(['click_text', 'key']);
	});

	it('releases keys and the mouse button left held when a later step fails', async () => {
		const {deps, released} = fake({}, {shown: false});
		const r = await runScript(v([
			{action: 'key_down', text: 'shift'},
			{action: 'key_down', text: 'cmd'},
			{action: 'left_mouse_down', coordinate: [10, 10]},
			{action: 'assert', text: 'Selected'},
			{action: 'left_mouse_up'},
		]), deps);
		expect(r.ok).toBe(false);
		expect(r.error).toBe('assert failed: "Selected" is not shown');
		expect(released).toEqual(['cmd', 'shift', 'left']);
		expect(r.released).toEqual(['cmd', 'shift', 'left button']);
	});

	it('releases what a successful script left held, but not what it let go itself', async () => {
		const {deps, released} = fake();
		const r = await runScript(v([
			{action: 'key_down', text: 'shift'},
			{action: 'key_down', text: 'alt'},
			{action: 'left_mouse_down'},
			{action: 'left_mouse_up'},
			{action: 'key_up', text: 'shift'},
		]), deps);
		expect(r.ok).toBe(true);
		expect(released).toEqual(['alt']);
		expect(r.released).toEqual(['alt']);
	});

	it('releases a key whose key_down itself failed partway', async () => {
		const {deps, released} = fake({
			key_down() {
				throw new Error('boom');
			},
		});
		const r = await runScript(v([{action: 'key_down', text: 'shift'}]), deps);
		expect(r.ok).toBe(false);
		expect(released).toEqual(['shift']);
	});

	it('asserts text present or gone, and pixels within tolerance, including against a saved colour', async () => {
		const shown = fake({}, {shown: true});
		expect((await runScript(v([{action: 'assert', text: 'Saved'}]), shown.deps)).steps[0]!.result).toEqual({passed: true});
		expect((await runScript(v([{action: 'assert', text: 'Saved', gone: true}]), shown.deps)).error).toBe('assert failed: "Saved" is still shown');

		const px = fake({pixel: {hex: '#3366cc'}}, {hex: '#3468cb'});
		expect((await runScript(v([{action: 'assert', pixel: {coordinate: [1, 1], color: '#3366CC'}}]), px.deps)).ok).toBe(true);
		const strict = await runScript(v([{action: 'assert', pixel: {coordinate: [1, 1], color: '#3366cc', tolerance: 1}}]), px.deps);
		expect(strict.error).toBe('assert failed: pixel at (1, 1) is #3468cb, expected #3366cc (±1)');
		const saved = await runScript(v([
			{action: 'pixel', coordinate: [5, 5], save_as: 'before'},
			{action: 'assert', pixel: {coordinate: [5, 5], color: '$before'}},
		]), px.deps);
		expect(saved.ok).toBe(true);
	});

	it('fails a find with save_as that matches nothing, and a later reference to an optional step that failed', async () => {
		const {deps} = fake({find: {matches: [], searched: ['ax', 'ocr']}});
		const r = await runScript(v([{action: 'find', text: 'Ghost', save_as: 'g'}]), deps);
		expect(r).toMatchObject({ok: false, failed_step: 0, error: 'nothing matched "Ghost", so there is nothing to save as "$g"'});

		const plain = await runScript(v([{action: 'find', text: 'Ghost'}]), deps);
		expect(plain.ok).toBe(true);
		expect(plain.steps[0]!.result).toEqual({count: 0, matches: []});

		const opt = await runScript(v([
			{
				action: 'find', text: 'Ghost', save_as: 'g', optional: true,
			},
			{action: 'left_click', coordinate: '$g'},
		]), deps);
		expect(opt).toMatchObject({ok: false, failed_step: 1, error: '"$g" has no value: the step that saves it failed or found nothing'});
	});

	it('passes wait_for its timeout (default 10 s), clamped to what is left of the script', async () => {
		const {deps, calls} = fake({wait_for: {met: 'found', elapsed_ms: 5, match: {text: 'Done', center: [1, 2]}}});
		const r = await runScript(v([
			{action: 'wait_for', text: 'Done'},
			{
				action: 'wait_for', text: 'Done', timeout: 3, save_as: 'd',
			},
			{action: 'left_click', coordinate: '$d'},
		]), deps);
		expect(r.ok).toBe(true);
		expect(calls[0]!.step.timeout).toBe(10);
		expect(calls[1]!.step.timeout).toBe(3);
		expect(calls[2]!.step.coordinate).toEqual([1, 2]);
		expect(r.steps[0]!.result).toEqual({
			met: 'found', elapsed_ms: 5, text: 'Done', center: [1, 2],
		});

		const short = fake({wait_for: {met: 'found'}});
		await runScript(v([{action: 'wait_for', text: 'Done', timeout: 60}]), short.deps, {maxMs: 2000});
		expect(short.calls[0]!.step.timeout).toBeLessThanOrEqual(2);
	});

	it('fails a step that outlasts its timeout, which optional excuses', async () => {
		const slow = async () => new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		const {deps} = fake({find: slow});
		const r = await runScript(v([{action: 'find', text: 'x', timeout: 0.05}]), deps);
		expect(r).toMatchObject({ok: false, failed_step: 0, error: 'step 0 (find) took longer than its timeout of 0.05 s'});
		const opt = await runScript(v([{
			action: 'find', text: 'x', timeout: 0.05, optional: true,
		}, {action: 'key', text: 'a'}]), deps);
		expect(opt.ok).toBe(true);
	});

	it('stops at the whole script\'s time limit, which optional does not excuse', async () => {
		const slow = async () => new Promise((resolve) => {
			setTimeout(resolve, 300);
		});
		const {deps, calls} = fake({find: slow});
		const r = await runScript(v([{action: 'find', text: 'x', optional: true}, {action: 'key', text: 'a'}]), deps, {maxMs: 50});
		expect(r).toMatchObject({ok: false, failed_step: 0});
		expect(r.error).toMatch(/reached its 0.05 s limit during step 0/);
		expect(calls.map((c) => c.action)).toEqual(['find']);
	});

	it('reports a ui_tree that cannot be read instead of failing the report', async () => {
		const {deps} = fake({}, {shown: false});
		deps.failureTree = async () => {
			throw new Error('not supported');
		};

		const r = await runScript(v([{action: 'assert', text: 'x'}]), deps);
		expect(r.fail_tree).toBe('(ui_tree unavailable: not supported)');
	});
});

describe('colorsMatch', () => {
	it('compares each channel within the tolerance', () => {
		expect(colorsMatch('#000000', '#080808', 8)).toBe(true);
		expect(colorsMatch('#000000', '#090000', 8)).toBe(false);
		expect(colorsMatch('#ff00ff', 'ff00ff', 0)).toBe(true);
	});
});

describe('runScript onStep', () => {
	it('reports each step as it starts, with the total, for the overlay caption', async () => {
		const {deps} = fake();
		const seen: string[] = [];
		deps.onStep = (i, total, step) => {
			seen.push(`${i}/${total} ${step.action}`);
		};

		const r = await runScript(v([{action: 'key', text: 'cmd+l'}, {action: 'type', text: 'x'}, {action: 'wait', duration: 0.01}]), deps);
		expect(r.ok).toBe(true);
		expect(seen).toEqual(['0/3 key', '1/3 type', '2/3 wait']);
	});
});

describe('runScript demo pace', () => {
	/** Fake clock: sleep advances it, so pauses are measured without waiting. */
	function paced(outputs: Record<string, unknown> = {}) {
		const f = fake(outputs);
		let clock = 0;
		const events: string[] = [];
		f.deps.now = () => clock;
		f.deps.sleep = async (ms) => {
			events.push(`sleep ${ms}`);
			clock += ms;
		};

		f.deps.onStart = (total) => events.push(`start ${total}`);
		f.deps.onStep = (i) => events.push(`step ${i}`);
		f.deps.onEnd = (r) => events.push(`end ${r.ok ? 'ok' : `failed ${r.failed_step}`}`);
		return {
			...f, events, advance(ms: number) {
				clock += ms;
			},
		};
	}

	const three = () => v([{action: 'key', text: 'cmd+l'}, {action: 'type', text: 'x'}, {action: 'key', text: 'return'}]);

	it('holds at the start and end and pauses after each step', async () => {
		const {deps, events} = paced();
		const r = await runScript(three(), deps, {paceMs: 900, holdMs: 1200});
		expect(r.ok).toBe(true);
		expect(events).toEqual(['start 3', 'sleep 1200', 'step 0', 'sleep 900', 'step 1', 'sleep 900', 'step 2', 'sleep 900', 'end ok', 'sleep 1200']);
		expect(r.paused_ms).toBe(5100);
		expect(r.elapsed_ms).toBe(5100);
		expect(r.steps.every((s) => s.ms === 0)).toBe(true);
	});

	it('does not pause at all when pace and hold are off', async () => {
		const {deps, events} = paced();
		const r = await runScript(three(), deps);
		expect(events.filter((e) => e.startsWith('sleep'))).toEqual([]);
		expect(r.paused_ms).toBeUndefined();
	});

	it('shows the outcome before the end hold on failure too, after the failure report', async () => {
		const {deps, events} = paced({
			type() {
				throw new Error('boom');
			},
		});
		const r = await runScript(three(), deps, {paceMs: 500, holdMs: 1000});
		expect(r.ok).toBe(false);
		expect(r.fail_tree).toBeDefined();
		expect(events).toEqual(['start 3', 'sleep 1000', 'step 0', 'sleep 500', 'step 1', 'end failed 1', 'sleep 1000']);
	});

	it('leaves pauses out of the script limit and wait_for timeouts', async () => {
		const {deps, calls, advance} = paced({
			key() {
				advance(1000);
			},
		});
		// 3 steps of 1 s each under a 3.5 s limit pass, with 3 × 5 s pauses and 2 × 5 s holds around them
		const r = await runScript(three(), deps, {paceMs: 5000, holdMs: 5000, maxMs: 3500});
		expect(r.ok).toBe(true);
		expect(r.paused_ms).toBe(25_000);

		const w = paced();
		await runScript(v([{action: 'key', text: 'a'}, {action: 'wait_for', text: 'Done', timeout: 10}]), w.deps, {paceMs: 5000, holdMs: 5000});
		const waited = w.calls.find((c) => c.action === 'wait_for')!;
		expect(waited.timeoutMs).toBe(10_000);
		expect(calls.length).toBe(3);
	});
});

describe('triple_click', () => {
	it('is a script step with a checked coordinate', () => {
		expect(v([{action: 'triple_click', coordinate: [10, 10]}]).steps[0]).toMatchObject({action: 'triple_click'});
		expect(() => v([{action: 'triple_click', coordinate: [99_999, 10]}])).toThrow();
	});
});
