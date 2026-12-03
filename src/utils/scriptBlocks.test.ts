import {describe, expect, it} from 'vitest';
import {
	runScript, validateScript, type ResolvedStep, type ScriptDeps,
} from './script.js';
import {redactSecrets} from './learning.js';

const space = {scale: 1, width: 1440, height: 900};
const v = (script: unknown) => validateScript(script, space);

/**
 * A fake screen: `shown` is the set of texts on it; actions can change it (`effects`). A fake clock
 * makes sleeps instant, so waits and retries are tested without real time passing.
 */
function world(shown: string[] = [], effects: Record<string, (step: ResolvedStep) => void> = {}, fails: Record<string, number> = {}) {
	const visible = new Set(shown);
	const calls: string[] = [];
	let clock = 0;
	const failures = {...fails};
	const deps: ScriptDeps = {
		async act(step) {
			const label = `${step.action}${step.text ? ` ${step.text}` : ''}`;
			calls.push(label);
			if ((failures[label] ?? 0) > 0) {
				failures[label]! -= 1;
				throw new Error(`${label} failed`);
			}

			effects[label]?.(step);
			if (step.action === 'find') {
				return {matches: visible.has(step.text!) ? [{text: step.text, center: [5, 5]}] : []};
			}

			if (step.action === 'click_text') {
				return {clicked: {text: step.text, center: [5, 5]}, method: 'mouse'};
			}

			return {ok: true};
		},
		async textShown(step) {
			return visible.has(step.text!);
		},
		async pixelHex() {
			return '#ffffff';
		},
		async releaseKey() {
			// Nothing is held in these tests
		},
		async releaseLeftButton() {
			// Nothing is held in these tests
		},
		async failureTree() {
			return 'window';
		},
		async sleep(ms) {
			clock += ms;
		},
		now: () => clock,
	};
	return {
		deps, calls, visible, show: (t: string) => visible.add(t), hide: (t: string) => visible.delete(t),
	};
}

describe('if', () => {
	it('takes then or else on what is shown now', async () => {
		const script = [{
			action: 'if', text: 'Accept cookies', then: [{action: 'click_text', text: 'Accept'}], else: [{action: 'key', text: 'Escape'}],
		}, {action: 'key', text: 'Return'}];
		const shown = world(['Accept cookies']);
		const r1 = await runScript(v(script), shown.deps);
		expect(shown.calls).toEqual(['click_text Accept', 'key Return']);
		expect(r1.steps.map((s) => s.at ?? String(s.i))).toEqual(['0.then.0', '0', '1']);
		expect(r1.steps[1]!.result).toEqual({branch: 'then'});

		const notShown = world();
		const r2 = await runScript(v(script), notShown.deps);
		expect(notShown.calls).toEqual(['key Escape', 'key Return']);
		expect(r2.steps[1]!.result).toEqual({branch: 'else'});
	});

	it('waits up to its timeout for the condition', async () => {
		const w = world();
		let polls = 0;
		const textShown = w.deps.textShown.bind(w.deps);
		w.deps.textShown = async (step) => {
			polls += 1;
			if (polls === 4) {
				w.show('Save changes?');
			}

			return textShown(step);
		};

		const r = await runScript(v([{
			action: 'if', text: 'Save changes?', timeout: 3, then: [{action: 'click_text', text: 'Save'}],
		}]), w.deps);
		expect(w.calls).toEqual(['click_text Save']);
		expect(r.ok).toBe(true);
	});

	it('reports a failure inside a branch by its path', async () => {
		const w = world(['Dialog'], {}, {'click_text OK': 1});
		const r = await runScript(v([{action: 'key', text: 'a'}, {action: 'if', text: 'Dialog', then: [{action: 'click_text', text: 'OK'}]}]), w.deps);
		expect(r).toMatchObject({
			ok: false, failed_step: 1, failed_at: '1.then.0', failed_action: 'click_text', error: 'click_text OK failed',
		});
	});
});

describe('repeat', () => {
	it('repeats until the condition holds, checking before each pass', async () => {
		let scrolls = 0;
		const w = world([], {
			'scroll down:600'() {
				scrolls += 1;
				if (scrolls === 3) {
					w.show('Advanced');
				}
			},
		});
		const r = await runScript(v([
			{
				action: 'repeat', until: {text: 'Advanced'}, times: 10, steps: [{action: 'scroll', coordinate: [700, 400], text: 'down:600'}],
			},
			{action: 'click_text', text: 'Advanced'},
		]), w.deps);
		expect(r.ok).toBe(true);
		expect(scrolls).toBe(3);
		expect(r.steps.find((s) => s.action === 'repeat')?.result).toEqual({passes: 3});
		expect(r.steps.map((s) => s.at).filter(Boolean)).toEqual(['0.steps.0#1', '0.steps.0#2', '0.steps.0#3']);

		const already = world(['Advanced']);
		await runScript(v([{action: 'repeat', until: {text: 'Advanced'}, steps: [{action: 'scroll', coordinate: [1, 1], text: 'down'}]}]), already.deps);
		expect(already.calls).toEqual([]);
	});

	it('fails when the condition never holds', async () => {
		const w = world();
		const r = await runScript(v([{
			action: 'repeat', until: {text: 'Never'}, times: 2, steps: [{action: 'key', text: 'Down'}],
		}]), w.deps);
		expect(r).toMatchObject({ok: false, failed_step: 0, error: expect.stringMatching(/ran 2 times and its until still doesn't hold: "Never" is not shown/)});
	});

	it('runs a fixed number of times without until', async () => {
		const w = world();
		await runScript(v([{action: 'repeat', times: 3, steps: [{action: 'key', text: 'Tab'}]}]), w.deps);
		expect(w.calls).toEqual(['key Tab', 'key Tab', 'key Tab']);
	});
});

describe('try', () => {
	it('runs catch on a failure and carries on', async () => {
		const w = world([], {}, {'click_text Maybe': 1});
		const r = await runScript(v([
			{action: 'try', steps: [{action: 'click_text', text: 'Maybe'}, {action: 'key', text: 'b'}], catch: [{action: 'key', text: 'Escape'}]},
			{action: 'key', text: 'Return'},
		]), w.deps);
		expect(r.ok).toBe(true);
		expect(w.calls).toEqual(['click_text Maybe', 'key Escape', 'key Return']);
		expect(r.steps.find((s) => s.action === 'try')?.result).toEqual({caught: '0.steps.0: click_text Maybe failed'});
	});

	it('reports no catch when the steps work', async () => {
		const w = world();
		const r = await runScript(v([{action: 'try', steps: [{action: 'key', text: 'a'}]}]), w.deps);
		expect(r.steps.at(-1)?.result).toEqual({caught: false});
	});
});

describe('retry', () => {
	it('tries a failing step again, then gives up', async () => {
		const flaky = world([], {}, {'click_text Save': 2});
		const r = await runScript(v([{action: 'click_text', text: 'Save', retry: 2}]), flaky.deps);
		expect(r.ok).toBe(true);
		expect(flaky.calls).toEqual(['click_text Save', 'click_text Save', 'click_text Save']);
		expect(r.steps[0]!.result).toMatchObject({text: 'Save', attempts: 3});

		const broken = world([], {}, {'click_text Save': 5});
		expect((await runScript(v([{action: 'click_text', text: 'Save', retry: 1}]), broken.deps)).ok).toBe(false);
		expect(broken.calls).toHaveLength(2);
	});
});

describe('validation of blocks', () => {
	it('checks nested steps with their path', () => {
		expect(() => v([{action: 'if', text: 'x', then: [{action: 'click_text'}]}])).toThrow(/step 0\.then\.0 \(click_text\): text is required/);
		expect(() => v([{action: 'try', steps: [{action: 'repeat', times: 2, steps: [{action: 'key', text: 'nope+nope'}]}]}])).toThrow(/step 0\.steps\.0\.steps\.0 \(key\)/);
	});

	it('requires what each block needs', () => {
		expect(() => v([{action: 'if', text: 'x'}])).toThrow(/then: \[steps\] is required/);
		expect(() => v([{action: 'if', then: [{action: 'key', text: 'a'}]}])).toThrow(/give either text/);
		expect(() => v([{action: 'repeat', steps: [{action: 'key', text: 'a'}]}])).toThrow(/give until/);
		expect(() => v([{action: 'try'}])).toThrow(/steps: \[steps\] is required/);
		expect(() => v([{action: 'key', text: 'a', then: [{action: 'key', text: 'b'}]}])).toThrow(/then belongs on if steps/);
		expect(() => v([{action: 'key', text: 'a', until: {text: 'x'}}])).toThrow(/until and times belong on repeat/);
		expect(() => v([{action: 'wait_for', text: 'a', any: ['b', 'c']}])).toThrow(/only one of them/);
	});

	it('counts nested steps toward the cap and times a repeat by its passes', () => {
		const many = Array.from({length: 120}, () => ({action: 'key', text: 'a'}));
		expect(() => v([{action: 'try', steps: many}, {action: 'try', steps: many}])).toThrow(/counting those inside if, repeat and try; the limit is 200/);
		expect(() => v([{action: 'repeat', times: 20, steps: [{action: 'wait', duration: 7}]}])).toThrow(/add up to 140 s/);
		expect(v([{
			action: 'if', text: 'x', then: [{action: 'wait', duration: 2}], else: [{action: 'wait', duration: 5}],
		}]).fixedMs).toBe(5000);
	});

	it('lets a later step use a point saved inside a block', () => {
		expect(() => v([{action: 'if', text: 'x', then: [{action: 'find', text: 'x', save_as: 'p'}]}, {action: 'left_click', coordinate: '$p'}])).not.toThrow();
	});
});

describe('memory keeps passwords out of nested steps too', () => {
	it('redacts a password typed inside a branch', () => {
		const {steps} = redactSecrets([{action: 'if', text: 'Sign in', then: [{action: 'click_text', text: 'Password'}, {action: 'type', text: 'Hunter2-Staging!'}]}]);
		expect(JSON.stringify(steps)).not.toMatch(/Hunter2/);
	});
});
