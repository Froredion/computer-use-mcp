/* eslint-disable camelcase */
import {describe, expect, it} from 'vitest';
import {
	categoryOf, checkLedger, parseAmount, parseCsv, sameDate, total, transactions,
} from './tasks.mjs';
import {timeSplit} from './run.mjs';

const goodRows = () => [
	['Date', 'Description', 'Category', 'Amount'],
	...transactions.map(([d, desc, a]) => [d, desc, categoryOf(desc), String(a)]),
	['', 'Total', '', String(total)],
];

describe('ledger task', () => {
	it('every transaction has a category', () => {
		for (const [, desc] of transactions) {
			expect(categoryOf(desc), desc).toBeTruthy();
		}
	});

	it('passes a correct ledger in the formats Numbers writes', () => {
		expect(checkLedger(goodRows())).toMatchObject({score: 13, max: 13, pass: true});
		const formatted = goodRows().map((r, i) => (i === 0 || i === 13
			? r
			: [
				new Date(`${r[0]}T12:00:00`).toLocaleDateString('en-US'), r[1], r[2], `${Number(r[3]) < 0 ? '-' : ''}$${Math.abs(Number(r[3])).toLocaleString('en-US', {minimumFractionDigits: 2})}`,
			]));
		expect(checkLedger(formatted).pass).toBe(true);
	});

	it('scores mistakes row by row', () => {
		const rows = goodRows();
		rows[2][2] = 'Food'; // Whole Foods should be Groceries
		rows[5][3] = '1850'; // rent sign flipped
		rows.splice(7, 1); // a row missing
		rows.at(-1)[3] = '0';
		const r = checkLedger(rows);
		expect(r.score).toBe(9);
		expect(r.pass).toBe(false);
		expect(r.problems.join('\n')).toMatch(/Whole Foods.*category Food/);
		expect(r.problems.join('\n')).toMatch(/Total is 0/);
		expect(checkLedger([['A', 'B']]).problems[0]).toMatch(/header/);
		const curly = goodRows();
		curly[9][1] = 'Trader Joe\u2019s #552';
		expect(checkLedger(curly).pass).toBe(true);
	});

	it('parses CSV, amounts and dates', () => {
		expect(parseCsv('\uFEFFa,"b, c",d\r\n"say ""hi""",2,\n')).toEqual([['a', 'b, c', 'd'], ['say "hi"', '2', '']]);
		expect(parseAmount('-$1,850.00')).toBe(-1850);
		expect(parseAmount('(21.00)')).toBe(-21);
		expect(parseAmount('4200')).toBe(4200);
		expect(parseAmount('')).toBeNaN();
		for (const s of ['2026-11-02', '11/2/2026', '11/2/26', '2 Nov 2026', 'Nov 2, 2026']) {
			expect(sameDate(s, '2026-11-02'), s).toBe(true);
		}

		expect(sameDate('2026-11-03', '2026-11-02')).toBe(false);
	});
});

describe('time split', () => {
	it('counts the time from each tool_use to its result as tool time', () => {
		const ev = (at, type, content) => ({at, event: {type, message: {content}}});
		const split = timeSplit([
			ev(4000, 'assistant', [{type: 'tool_use', id: 'a'}]),
			ev(4500, 'user', [{type: 'tool_result', tool_use_id: 'a'}]),
			ev(9000, 'assistant', [{type: 'tool_use', id: 'b'}]),
			ev(11_000, 'user', [{type: 'tool_result', tool_use_id: 'b'}]),
		], 12_000);
		expect(split).toEqual({tool_s: 2.5, claude_s: 9.5, first_call_s: 4});
		// Two calls sent together, running 1-6 s and 1-3 s: 5 s of tool time, not 7
		const parallel = timeSplit([
			ev(1000, 'assistant', [{type: 'tool_use', id: 'a'}]),
			ev(1000, 'assistant', [{type: 'tool_use', id: 'b'}]),
			ev(3000, 'user', [{type: 'tool_result', tool_use_id: 'b'}]),
			ev(6000, 'user', [{type: 'tool_result', tool_use_id: 'a'}]),
		], 8000);
		expect(parallel.tool_s).toBe(5);
	});
});
