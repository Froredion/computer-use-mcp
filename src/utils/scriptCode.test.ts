import {describe, expect, it} from 'vitest';
import {compileCode, runCode} from './scriptCode.js';
import type {ScriptDeps, ScriptStep} from './script.js';

const space = {scale: 1, width: 1440, height: 900};

/** A fake screen: `shown` texts are on it; clicking "Next" shows "Page 2". Sleeps are instant. */
function world(shown: string[] = []) {
	const visible = new Set(shown);
	const calls: string[] = [];
	const released: string[] = [];
	let clock = 0;
	const deps: ScriptDeps = {
		async act(step) {
			calls.push(`${step.action}${step.text ? ` ${step.text}` : ''}${step.coordinate ? ` ${step.coordinate.join(',')}` : ''}`);
			if (step.action === 'find') {
				return {matches: visible.has(step.text!) ? [{text: step.text, center: [10, 20]}] : []};
			}

			if (step.action === 'click_text') {
				if (!visible.has(step.text!)) {
					throw new Error(`"${step.text}" not found`);
				}

				if (step.text === 'Next') {
					visible.add('Page 2');
				}

				return {clicked: {text: step.text, center: [10, 20]}, method: 'mouse'};
			}

			if (step.action === 'pixel') {
				return {hex: '#ff0000'};
			}

			if (step.action === 'ui_tree') {
				return 'window "Test"';
			}

			if (step.action === 'wait') {
				clock += step.duration! * 1000;
			}

			return {ok: true};
		},
		async textShown(step) {
			return visible.has(step.text!);
		},
		async pixelHex() {
			return '#ff0000';
		},
		async releaseKey(text) {
			released.push(text);
		},
		async releaseLeftButton() {
			released.push('left');
		},
		async failureTree() {
			return 'window "Test"';
		},
		async sleep(ms) {
			clock += ms;
		},
		now: () => clock,
	};
	return {
		deps, calls, released, visible,
	};
}

describe('compileCode', () => {
	it('names the line of a syntax error', () => {
		expect(() => {
			compileCode('await key("a")\nconst = 5;\nawait key("b")');
		}).toThrow(/SyntaxError.*\(line 2\)/);
		expect(() => {
			compileCode('await key("a")\nif (x) {');
		}).toThrow(/end of the code/);
	});

	it('takes top-level await and return', () => {
		expect(() => {
			compileCode('const x = await find("a"); return x.length');
		}).not.toThrow();
	});
});

describe('runCode', () => {
	it('runs actions in order and returns what the code returns', async () => {
		const w = world(['Inbox']);
		const r = await runCode(`
			await key("cmd+l");
			await type("example.com\\n");
			const hits = await find("Inbox");
			await left_click(hits[0].center);
			return {count: hits.length, colour: await pixel([5, 5])};
		`, w.deps, {space});
		expect(r.ok).toBe(true);
		expect(r.return_value).toEqual({count: 1, colour: '#ff0000'});
		expect(w.calls).toEqual(['key cmd+l', 'type example.com\n', 'find Inbox', 'left_click 10,20', 'pixel 5,5']);
		expect(r.steps.map((s) => s.action)).toEqual(['key', 'type', 'find', 'left_click', 'pixel']);
	});

	it('takes the argument shapes models guess', async () => {
		const w = world(['Inbox']);
		const r = await runCode(`
			await key("cmd", "n");
			await left_click(10, 20);
			await wait(500);
		`, w.deps, {space});
		expect(r.ok).toBe(true);
		expect(w.calls).toEqual(['key cmd+n', 'left_click 10,20', 'wait']);
		expect(r.steps[2]?.ms).toBeLessThan(2000);
	});

	it('takes options given as an object first, then more options', async () => {
		const w = world(['Untitled']);
		const r = await runCode('return await wait_for({any: ["Save", "Untitled"]}, {timeout: 2});', w.deps, {space});
		expect(r.ok).toBe(true);
		expect(w.calls).toEqual(['wait_for']);
	});

	it('saves with save_as(path) like any other action', async () => {
		const w = world();
		const r = await runCode('await type("hi"); await save_as("~/notes/a");', w.deps, {space});
		expect(r.ok).toBe(true);
		expect(w.calls).toEqual(['type hi', 'save_as ~/notes/a']);
	});

	it('branches and loops in plain JavaScript', async () => {
		const w = world(['Next']);
		const r = await runCode(`
			for (let i = 0; i < 5; i++) {
				if ((await find("Page 2")).length) return i;
				await click_text("Next", {role: "button"});
			}
			throw new Error("never got there");
		`, w.deps, {space});
		expect(r.ok).toBe(true);
		expect(r.return_value).toBe(1);
	});

	it('lets the code catch a failed action and carry on, noting it', async () => {
		const w = world(['OK']);
		const r = await runCode(`
			try { await click_text("Cookie banner"); } catch (e) { log("no banner:", e.message); }
			await click_text("OK");
		`, w.deps, {space});
		expect(r.ok).toBe(true);
		expect(r.logs).toEqual(['no banner: "Cookie banner" not found']);
		expect(r.steps[0]).toMatchObject({action: 'click_text', caught: '"Cookie banner" not found'});
	});

	it('reports an uncaught failed action as the failed step, with the window', async () => {
		const w = world();
		const r = await runCode('await key("tab");\nawait click_text("Save");', w.deps, {space});
		expect(r).toMatchObject({
			ok: false, failed_step: 1, failed_action: 'click_text', error: '"Save" not found', fail_tree: 'window "Test"',
		});
		expect(r.steps.map((s) => s.action)).toEqual(['key']);
		expect(r.steps_done).toBe(1);
	});

	it('reports a code error with its line', async () => {
		const w = world();
		const r = await runCode('await key("a");\nconst x = null;\nx.y;', w.deps, {space});
		expect(r.ok).toBe(false);
		expect(r.error).toMatch(/^TypeError: .*\(line 3\)$/);
		expect(r.failed_step).toBeUndefined();
	});

	it('checks each call like a step, and points if/repeat/try at JavaScript', async () => {
		const w = world();
		const bad = await runCode('await key("notakey+++")', w.deps, {space});
		expect(bad).toMatchObject({ok: false, failed_step: 0, failed_action: 'key'});
		expect(bad.error).toMatch(/^key\(\): invalid key/);
		const block = await runCode('await act({action: "repeat", times: 2, steps: [{action: "key", text: "a"}]})', w.deps, {space});
		expect(block.error).toMatch(/use JavaScript's for or while/);
		expect(w.calls).toEqual([]);
	});

	it('runs calls one at a time even when not awaited one by one', async () => {
		const w = world();
		const r = await runCode('await Promise.all([key("a"), key("b"), key("c")])', w.deps, {space});
		expect(r.ok).toBe(true);
		expect(w.calls).toEqual(['key a', 'key b', 'key c']);
	});

	it('releases keys the code left held', async () => {
		const w = world();
		const r = await runCode('await key_down("shift"); await left_mouse_down();', w.deps, {space});
		expect(r.released).toEqual(['shift', 'left button']);
		expect(w.released).toEqual(['shift', 'left']);
	});

	it('ends a runaway loop at the time limit', async () => {
		const w = world();
		w.deps.now = () => performance.now();
		const r = await runCode('while (true) {}', w.deps, {space, maxMs: 300});
		expect(r.ok).toBe(false);
		expect(r.error).toMatch(/limit/);
	});

	it('gives the code no require, process or eval', async () => {
		const w = world();
		const r = await runCode('return [typeof require, typeof process, typeof setTimeout]', w.deps, {space});
		expect(r.return_value).toEqual(['undefined', 'undefined', 'undefined']);
		const e = await runCode('return eval("1")', w.deps, {space});
		expect(e.ok).toBe(false);
	});

	it('returns ui_tree text to the code rather than the result, and lists what ran', async () => {
		const w = world();
		const executed: ScriptStep[] = [];
		const r = await runCode('return (await ui_tree()).length', w.deps, {space, executed});
		expect(r.return_value).toBe('window "Test"'.length);
		expect(r.trees).toEqual([]);
		expect(executed).toEqual([{action: 'ui_tree'}]);
	});

	it('takes positional fields and an options object', async () => {
		const w = world();
		const executed: ScriptStep[] = [];
		await runCode('await scroll([100, 200], "down:600"); await hold_key("w", 0.5); await focus_app("Safari"); await left_click_drag([5, 6], {start_coordinate: [1, 2]})', w.deps, {space, executed});
		expect(executed).toEqual([
			{action: 'scroll', coordinate: [100, 200], text: 'down:600'},
			{action: 'hold_key', text: 'w', duration: 0.5},
			{action: 'focus_app', app: 'Safari'},
			{action: 'left_click_drag', coordinate: [5, 6], start_coordinate: [1, 2]},
		]);
	});
});
