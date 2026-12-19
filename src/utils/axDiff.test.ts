import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';
import {describeChanges, type Snapshot} from './axDiff.js';
import type {AxNode} from './perception.js';

const form = JSON.parse(readFileSync(new URL('fixtures/safari-vendor-form.json', import.meta.url), 'utf8')) as {nodes: AxNode[]};
const opts = {
	screen: {
		x: 0, y: 0, w: 4000, h: 3000,
	}, scale: 2,
};
const snap = (edit: (nodes: AxNode[]) => void = () => undefined, title = 'New vendor - Ledgerly Admin'): Snapshot => {
	const nodes = structuredClone(form.nodes);
	edit(nodes);
	return {app: 'Safari', title, nodes};
};

const byTitle = (nodes: AxNode[], title: string) => nodes.find((n) => n.title === title)!;

describe('describeChanges', () => {
	it('says when nothing changed', () => {
		expect(describeChanges(snap(), snap(), opts)).toBe('no change in the window\'s outline');
	});

	it('reports a value that changed and where focus went', () => {
		const after = snap((nodes) => {
			byTitle(nodes, 'Billing email').value = 'a@b.c';
			byTitle(nodes, 'Billing email').foc = true;
		});
		const text = describeChanges(snap(), after, opts);
		expect(text).toContain('~ textfield "Billing email": "" -> "a@b.c"');
		expect(text).toMatch(/^focus: textfield "Billing email" @\d+,\d+ \d+x\d+$/mu);
		expect(text.split('\n')).toHaveLength(2);
	});

	it('reports what appeared, with where it is, and what went away', () => {
		const after = snap((nodes) => {
			nodes.push({
				i: nodes.length, p: 12, d: 4, role: 'AXStaticText', value: 'Billing email is required', en: true, x: 998, y: 200, w: 300, h: 18,
			});
			const save = byTitle(nodes, 'Save vendor');
			save.w = 0;
		});
		const text = describeChanges(snap(), after, opts);
		expect(text).toMatch(/^\+ text "Billing email is required" @\d+,\d+ \d+x\d+$/mu);
		expect(text).toContain('- button "Save vendor"');
	});

	it('summarises a new page instead of listing every line', () => {
		const after: Snapshot = {
			app: 'Safari',
			title: 'Vendors - Ledgerly Admin',
			nodes: [
				{
					i: 0, p: -1, d: 0, role: 'AXWindow', title: 'Vendors - Ledgerly Admin', en: true, x: 0, y: 0, w: 1000, h: 800,
				},
				...Array.from({length: 40}, (_, k) => ({
					i: k + 1, p: 0, d: 1, role: 'AXLink', title: `Vendor ${k}`, en: true, x: 10, y: 20 + (k * 18), w: 100, h: 16,
				})),
			],
		};
		const text = describeChanges(snap(), after, opts);
		expect(text.split('\n')[0]).toBe('window: "New vendor - Ledgerly Admin" -> "Vendors - Ledgerly Admin"');
		expect(text).toMatch(/… \d+ added, \d+ removed in all/u);
		expect(text.split('\n').length).toBeLessThanOrEqual(26);
	});
});
