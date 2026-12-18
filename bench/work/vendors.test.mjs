/* eslint-disable camelcase -- vendor fields are the HTML form field names */
import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	adminUrl, categories, checkVendors, countries, currencies, edit, fields, initialVendors, methods, newVendors, startAdmin, terms, vendorsPrompt,
} from './vendors.mjs';

const done = () => {
	const stored = initialVendors();
	Object.assign(stored[0], edit.changes);
	return [...stored, ...newVendors.map((v, i) => ({id: 3 + i, ...v}))];
};

describe('vendors task', () => {
	it('every value asked for can be chosen on the form', () => {
		for (const v of newVendors) {
			expect(countries).toContain(v.country);
			expect(currencies).toContain(v.currency);
			expect(terms).toContain(v.terms);
			expect(methods).toContain(v.method);
			expect(categories).toContain(v.category);
		}
	});

	it('a finished store scores full marks', () => {
		const r = checkVendors(done());
		expect(r.problems).toEqual([]);
		expect(r.pass).toBe(true);
		expect(r.max).toBe((newVendors.length * fields.length) + 4);
	});

	it('finds wrong fields, duplicates, collateral changes and the untouched start', () => {
		const stored = done();
		stored[3].currency = 'EUR';
		stored.push({...stored[4], id: 9});
		stored[1].terms = 'Net 30';
		const r = checkVendors(stored);
		expect(r.pass).toBe(false);
		expect(r.problems.join('\n')).toMatch(/currency/);
		expect(r.problems.join('\n')).toMatch(/saved 2 times/);
		expect(r.problems.join('\n')).toMatch(/Blue Harbor\.terms/);
		expect(checkVendors(initialVendors()).score).toBe(1);
	});

	it('the prompt gives every field of every new vendor', () => {
		const p = vendorsPrompt();
		for (const v of newVendors) {
			for (const value of Object.values(v).filter((x) => typeof x === 'string' && x)) {
				expect(p).toContain(value);
			}
		}
	});

	it('the admin saves a posted vendor and an edit, and rejects a form missing required fields', async () => {
		const store = join(mkdtempSync(join(tmpdir(), 'vendors-')), 'vendors.json');
		const admin = await startAdmin(store);
		try {
			const post = (path, v) => {
				const body = new URLSearchParams();
				for (const [name] of fields) {
					if (typeof v[name] === 'boolean') {
						if (v[name]) {
							body.set(name, '1');
						}
					} else {
						body.set(name, v[name] ?? '');
					}
				}

				return fetch(new URL(path, adminUrl), {method: 'POST', body, redirect: 'manual'});
			};

			expect((await post('/vendors', {legal_name: 'X'})).status).toBe(422);
			for (const v of newVendors) {
				// eslint-disable-next-line no-await-in-loop -- in order, like a person saving one after another
				expect((await post('/vendors', v)).status).toBe(303);
			}

			expect((await post('/vendors/1', {...initialVendors()[0], ...edit.changes})).status).toBe(303);
			const form = await (await fetch(new URL('/vendors/new', adminUrl))).text();
			expect(form).toContain('<label class="f" for="tax_id">Tax ID</label>');
			expect(checkVendors(JSON.parse(readFileSync(store, 'utf8'))).pass).toBe(true);
		} finally {
			await admin.close();
		}
	});
});
