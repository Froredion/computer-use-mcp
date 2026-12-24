import {mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	checkTickets, expectedStatus, helpdeskPrompt, initialTickets, perPage, startDesk,
} from './helpdesk.mjs';

describe('helpdesk task', () => {
	it('has work for both rules, near misses, and spans every page', () => {
		const t = initialTickets();
		const want = t.map(expectedStatus);
		expect(want.filter((s) => s === 'Closed')).toHaveLength(6);
		expect(want.filter((s) => s === 'Escalated')).toHaveLength(7);
		// A young refund, "refurbished", and a Pending Enterprise ticket are left alone
		expect(expectedStatus(t.find((x) => x.subject === 'Refund for annual plan'))).toBe('Open');
		expect(expectedStatus(t.find((x) => x.subject.startsWith('Refurbished')))).toBe('Open');
		expect(expectedStatus(t.find((x) => x.subject === 'API rate limit questions'))).toBe('Pending');
		for (let p = 0; p < t.length / perPage; p++) {
			expect(want.slice(p * perPage, (p + 1) * perPage).some((s, i) => s !== t[(p * perPage) + i].status)).toBe(true);
		}
	});

	it('scores a finished store full marks and an untouched one as missing all changes', () => {
		const done = initialTickets().map((t) => ({...t, status: expectedStatus(t)}));
		expect(checkTickets(done)).toMatchObject({score: 30, max: 30, pass: true});
		expect(checkTickets(initialTickets())).toMatchObject({score: 17, pass: false});
	});

	it('closes and escalates through the pages it serves', async () => {
		const store = join(mkdtempSync(join(tmpdir(), 'cu-desk-')), 'tickets.json');
		const desk = await startDesk(store, 0);
		try {
			const base = desk.url.replace('/tickets', '');
			const page2 = await (await fetch(`${desk.url}?page=2`)).text();
			expect(page2).toContain('T-1051');
			expect(page2).toContain('aria-label="Close T-1051"');
			const r = await fetch(`${base}/tickets/T-1051/close?page=2`, {method: 'POST', redirect: 'manual'});
			expect(r.status).toBe(303);
			expect(r.headers.get('location')).toContain('page=2');
			expect(JSON.parse(readFileSync(store, 'utf8')).find((t) => t.id === 'T-1051').status).toBe('Closed');
		} finally {
			await desk.close();
		}
	});

	it('gives the rules in the prompt', () => {
		expect(helpdeskPrompt()).toMatch(/more than 7 days old/);
	});
});
