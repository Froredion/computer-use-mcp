import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import type {AxNode} from './perception.js';
import {
	candidates, ground, matchScore, runSubgoals, type Subgoal, type SubgoalDeps,
} from './subgoal.js';

/** Safari's tree for the bench's New vendor form (bench/work/vendors.mjs), read on macOS. */
const form = JSON.parse(readFileSync(new URL('fixtures/safari-vendor-form.json', import.meta.url), 'utf8')) as {nodes: AxNode[]};

/** A fake browser: clicks, typing and keys change the tree the way the form would. */
function fakeApp(opts: {ignoreTyping?: string; dropFirstKey?: string} = {}) {
	const nodes = structuredClone(form.nodes);
	let focused: AxNode | undefined;
	const log: string[] = [];
	let t = 0;
	const deps: SubgoalDeps = {
		async tree() {
			t += 20;
			return structuredClone(nodes);
		},
		async click(n) {
			const node = nodes[n.i]!;
			log.push(`click ${node.role} ${node.title ?? ''}`);
			focused = node;
			if (node.role === 'AXCheckBox') {
				node.value = node.value === '1' ? '0' : '1';
			}

			if (node.role === 'AXRadioButton') {
				for (const r of nodes.filter((x) => x.role === 'AXRadioButton' && x.p !== node.p && nodes[x.p]?.p === nodes[node.p]?.p)) {
					r.value = '0';
				}

				node.value = '1';
			}
		},
		async key(text) {
			log.push(`key ${text}`);
			if ((text === 'cmd+a' || text === 'Delete') && focused?.role === 'AXTextField' && text === 'Delete') {
				focused.value = '';
			}
		},
		async type(text) {
			log.push(`type ${text}`);
			if (focused && focused.title !== opts.ignoreTyping) {
				// A keystroke lost the first time this field is typed into (a page field still taking focus)
				const drop = focused.title === opts.dropFirstKey && !log.slice(0, -1).some((l) => l === `type ${text}`);
				focused.value = drop ? text.slice(0, 1) + text.slice(2) : text;
			}
		},
		async sleep(ms) {
			t += ms;
		},
		now: () => t,
		platform: 'darwin',
	};
	return {deps, nodes, log};
}

describe('matchScore', () => {
	it('ranks exact over prefix over contained over shared words', () => {
		const exact = matchScore('Tax ID', 'Tax ID');
		const prefix = matchScore('Payment', 'Payment method');
		const contained = matchScore('email', 'Billing email');
		const shared = matchScore('expense category', 'Default category for expenses');
		expect(exact).toBe(1);
		expect(prefix).toBeLessThan(exact);
		expect(contained).toBeGreaterThan(0);
		expect(shared).toBeGreaterThan(0);
		expect(matchScore('Country', 'Currency')).toBe(0);
	});
});

describe('candidates', () => {
	it('finds every control on the vendor form with its label', () => {
		const labels = candidates(form.nodes).map((c) => `${c.kind}:${c.label}`);
		for (const want of ['text:Legal name', 'text:Billing email', 'choice:Country', 'radiogroup:Payment terms', 'radio:Net 30', 'checkbox:1099 contractor', 'text:Notes', 'press:Save vendor', 'press:Cancel']) {
			expect(labels).toContain(want);
		}
	});
});

describe('ground', () => {
	const cands = candidates(form.nodes);
	it('picks the field for a value, with a margin', () => {
		const g = ground({target: 'Display name', value: 'x'}, cands);
		expect(g.ok && g.best.label).toBe('Display name');
	});

	it('hands back when nothing matches, or when the match can\'t take the value', () => {
		expect(ground({target: 'IBAN', value: 'x'}, cands)).toMatchObject({ok: false, reason: 'not_found'});
		expect(ground({target: 'Save vendor', value: 'x'}, cands)).toMatchObject({ok: false, reason: 'cannot_set'});
	});

	it('hands back on two equally good matches', () => {
		const twice = [...cands, {...cands.find((c) => c.label === 'Phone')!, node: {...cands.find((c) => c.label === 'Phone')!.node, i: 999}}];
		expect(ground({target: 'Phone', value: '1'}, twice)).toMatchObject({ok: false, reason: 'ambiguous'});
	});
});

describe('runSubgoals', () => {
	const vendor: Subgoal[] = [
		{target: 'Legal name', value: 'Lumen Cloud GmbH'},
		{target: 'Billing email', value: 'billing@lumencloud.de'},
		{target: 'Country', value: 'Germany'},
		{target: 'Payment terms', value: 'Net 30'},
		{target: '1099 contractor', value: false},
		{target: 'Purchase order required', value: true},
		{target: 'Save vendor'},
	];

	it('fills a form by labels and verifies each field', async () => {
		const app = fakeApp();
		const r = await runSubgoals(vendor, app.deps);
		expect(r.escalated).toBeUndefined();
		expect(r.ok).toBe(true);
		expect(r.done.map((d) => d.verified)).toEqual([true, true, true, true, true, true, undefined]);
		// The unticked checkbox that should stay unticked isn't clicked
		expect(app.log.filter((l) => l.includes('1099'))).toEqual([]);
		expect(app.log).toContain('click AXRadioButton Net 30');
		expect(app.log.at(-1)).toBe('click AXButton Save vendor');
	});

	it('hands back when a value doesn\'t stick, with what is shown', async () => {
		const app = fakeApp({ignoreTyping: 'Billing email'});
		const r = await runSubgoals(vendor, app.deps);
		expect(r.ok).toBe(false);
		expect(r.done).toHaveLength(1);
		expect(r.escalated).toMatchObject({index: 1, reason: 'not_verified'});
	});

	it('types a field again when a keystroke was lost, then verifies it', async () => {
		const app = fakeApp({dropFirstKey: 'Legal name'});
		const r = await runSubgoals(vendor, app.deps);
		expect(r.ok).toBe(true);
		expect(app.log.filter((l) => l === 'type Lumen Cloud GmbH')).toHaveLength(2);
	});

	it('won\'t press a risky button unless allowed', async () => {
		const app = fakeApp();
		app.nodes.find((n) => n.title === 'Save vendor')!.title = 'Delete vendor';
		const r = await runSubgoals([{target: 'Delete vendor'}], app.deps);
		expect(r.escalated?.reason).toBe('risky');
		expect(app.log).toEqual([]);
		expect((await runSubgoals([{target: 'Delete vendor', risky_ok: true}], app.deps)).ok).toBe(true);
	});

	it('waits for a control that appears late, but not forever', async () => {
		const app = fakeApp();
		const {tree} = app.deps;
		let reads = 0;
		app.deps.tree = async () => {
			reads += 1;
			return reads < 4 ? [] : tree();
		};

		expect((await runSubgoals([{target: 'Tax ID', value: 'x'}], app.deps)).ok).toBe(true);
		expect((await runSubgoals([{target: 'IBAN', value: 'x'}], fakeApp().deps)).escalated?.reason).toBe('not_found');
	});

	it('hands back on an option the radio group doesn\'t have', async () => {
		const r = await runSubgoals([{target: 'Payment terms', value: 'Net 90'}], fakeApp().deps);
		expect(r.escalated).toMatchObject({reason: 'no_option'});
	});
});
