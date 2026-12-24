// Work benchmark tasks: real jobs of 20-60 GUI actions, each with a fixed starting state and a
// scripted check of the result (not just of the model's answer). See bench/work/README.md.
//
// Setup and checks use files and `open` only, never AppleScript: Apple events need an Automation
// permission per app that a headless session can't answer.
import {execFileSync} from 'node:child_process';
import {
	existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {helpdeskTask} from './helpdesk.mjs';
import {vendorsTask} from './vendors.mjs';

export const sh = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true}).trim();
	} catch {
		return '';
	}
};

// ---------------------------------------------------------------- accounting: statement -> ledger

/** The bank statement: date, description, amount (negative = money out). */
export const transactions = [
	['2026-11-02', 'Payment from Northwind Traders', 4200],
	['2026-11-03', 'Whole Foods Market #1043', -84.37],
	['2026-11-04', 'GitHub, Inc. subscription', -21],
	['2026-11-05', 'Uber trip 8QX2', -18.9],
	['2026-11-07', 'Rent November - Harbor Lofts', -1850],
	['2026-11-09', 'Starbucks Store 2211', -6.45],
	['2026-11-12', 'United Airlines ticket 016-2231', -412.8],
	['2026-11-15', 'Figma Professional', -15],
	['2026-11-18', 'Trader Joe\'s #552', -63.12],
	['2026-11-21', 'Payment from Contoso Ltd', 1375.5],
	['2026-11-24', 'Chipotle 1878', -13.25],
	['2026-11-27', 'Uber trip 3LM9', -24.1],
];

/** The rules given to the agent, and used to check its answer. */
export const categoryRules = [
	['Income', /^Payment from/],
	['Groceries', /Whole Foods|Trader Joe/],
	['Software', /GitHub|Figma/],
	['Travel', /Uber|United Airlines/],
	['Rent', /^Rent/],
	['Meals', /Starbucks|Chipotle/],
];

export const categoryOf = (description) => categoryRules.find(([, re]) => re.test(description))?.[0];
export const total = Math.round(transactions.reduce((s, [, , a]) => s + a, 0) * 100) / 100;

const money = (a) => `${a < 0 ? '-' : ''}$${Math.abs(a).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;

export function statementHtml() {
	const rows = transactions.map(([d, desc, a]) => `<tr><td>${d}</td><td>${desc}</td><td class="amt">${money(a)}</td></tr>`).join('\n');
	return `<!doctype html><html><head><meta charset="utf-8"><title>Harbor Bank - Statement November 2026</title>
<style>body{font:15px -apple-system,Segoe UI,sans-serif;margin:40px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 12px}.amt{text-align:right}</style>
</head><body><h1>Harbor Bank</h1><p>Business checking ****4471 &middot; Statement for November 2026</p>
<table><thead><tr><th>Date</th><th>Description</th><th>Amount</th></tr></thead><tbody>
${rows}
</tbody></table></body></html>`;
}

/** Parse a CSV as Numbers or Excel writes it (quoted fields, "" escapes, CRLF or LF). */
export function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	const t = text.replace(/^\uFEFF/, '');
	for (let i = 0; i < t.length; i += 1) {
		const c = t[i];
		if (quoted) {
			if (c === '"' && t[i + 1] === '"') {
				field += '"';
				i += 1;
			} else if (c === '"') {
				quoted = false;
			} else {
				field += c;
			}
		} else if (c === '"') {
			quoted = true;
		} else if (c === ',' || c === ';') {
			row.push(field);
			field = '';
		} else if (c === '\n' || c === '\r') {
			if (c === '\r' && t[i + 1] === '\n') {
				i += 1;
			}

			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else {
			field += c;
		}
	}

	if (field || row.length > 0) {
		row.push(field);
		rows.push(row);
	}

	return rows.filter((r) => r.some((f) => f.trim()));
}

/** "-$1,850.00", "(1,850.00)", "1850" -> number, or NaN. */
export function parseAmount(s) {
	const t = String(s).trim();
	const negative = /^-|^\(.*\)$|-$/.test(t);
	const n = Number(t.replace(/[^\d.]/g, ''));
	return t && Number.isFinite(n) ? (negative ? -n : n) : Number.NaN;
}

/** Date cells come back as Numbers formats them: accept 2026-11-02, 11/2/2026, 2 Nov 2026, Nov 2, 2026. */
export function sameDate(cell, iso) {
	const [y, m, d] = iso.split('-').map(Number);
	const t = String(cell).trim();
	const nums = (t.match(/\d+/g) ?? []).map(Number);
	const month = /jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/i.exec(t)?.[0].toLowerCase();
	if (month) {
		const mi = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(month) + 1;
		return mi === m && nums.includes(d) && nums.some((n) => n === y || n === y % 100);
	}

	return (nums[0] === y && nums[1] === m && nums[2] === d) // ISO
		|| (nums[0] === m && nums[1] === d && (nums[2] === y || nums[2] === y % 100)) // US
		|| (nums[0] === d && nums[1] === m && (nums[2] === y || nums[2] === y % 100)); // day first
}

/**
 * Score an exported ledger: one point per transaction row with the right date, description,
 * category and amount, and one for a Total row with the right sum. Returns {score, max, pass, problems}.
 */
export function checkLedger(rows) {
	const problems = [];
	const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
	const col = (name) => header.indexOf(name);
	const [ci, cd, cc, ca] = ['date', 'description', 'category', 'amount'].map(col);
	if ([ci, cd, cc, ca].some((i) => i < 0)) {
		return {
			score: 0, max: transactions.length + 1, pass: false, problems: [`header is ${JSON.stringify(rows[0])}`],
		};
	}

	const body = rows.slice(1);
	let score = 0;
	for (const [date, desc, amount] of transactions) {
		// Apps turn ' into ’ as you type (smart quotes): that's still the statement's description
		const plain = (x) => x.trim().toLowerCase().replace(/[\u2018\u2019]/g, '\'');
		const row = body.find((r) => plain(r[cd] ?? '') === plain(desc));
		if (!row) {
			problems.push(`missing "${desc}"`);
			continue;
		}

		const wrong = [];
		if (!sameDate(row[ci], date)) {
			wrong.push(`date ${row[ci]}`);
		}

		if ((row[cc] ?? '').trim().toLowerCase() !== categoryOf(desc).toLowerCase()) {
			wrong.push(`category ${row[cc]}`);
		}

		if (Math.abs(parseAmount(row[ca]) - amount) > 0.005) {
			wrong.push(`amount ${row[ca]}`);
		}

		if (wrong.length > 0) {
			problems.push(`"${desc}": ${wrong.join(', ')}`);
		} else {
			score += 1;
		}
	}

	const totalRow = body.find((r) => r.some((f) => f.trim().toLowerCase() === 'total'));
	if (!totalRow) {
		problems.push('no Total row');
	} else if (Math.abs(parseAmount(totalRow[ca]) - total) > 0.005) {
		problems.push(`Total is ${totalRow[ca]}, expected ${total}`);
	} else {
		score += 1;
	}

	const extra = body.length - transactions.length - (totalRow ? 1 : 0);
	if (extra > 0) {
		problems.push(`${extra} extra row(s)`);
	}

	const max = transactions.length + 1;
	return {
		score, max, pass: score === max && extra <= 0, problems,
	};
}

/** Find the exported CSV: Numbers writes FILE.csv for one table, or a folder of CSVs for several. */
export function findExport(dir, base) {
	const file = join(dir, `${base}.csv`);
	if (existsSync(file)) {
		return file;
	}

	const folder = join(dir, base);
	if (existsSync(folder)) {
		const csv = readdirSync(folder).find((f) => f.endsWith('.csv'));
		return csv ? join(folder, csv) : undefined;
	}

	const any = readdirSync(dir).find((f) => f.startsWith(base) && f.endsWith('.csv'));
	return any ? join(dir, any) : undefined;
}

export function macTasks({workDir}) {
	const numbers = 'Numbers Creator Studio';
	return [{
		id: 'A1-ledger',
		title: 'Bank statement into a ledger (Safari -> Numbers, export CSV)',
		apps: [{name: 'Safari', process: 'Safari'}, {name: numbers, process: 'Numbers'}],
		setup() {
			rmSync(workDir, {recursive: true, force: true});
			mkdirSync(workDir, {recursive: true});
			writeFileSync(join(workDir, 'statement.html'), statementHtml());
			writeFileSync(join(workDir, 'ledger.csv'), 'Date,Description,Category,Amount\n');
			// Don't restore windows from earlier runs
			sh('open', ['-a', 'Safari', join(workDir, 'statement.html'), '--args', '-ApplePersistenceIgnoreState', 'YES']);
			sh('open', ['-a', numbers, join(workDir, 'ledger.csv'), '--args', '-ApplePersistenceIgnoreState', 'YES']);
		},
		prompt: [
			'November\'s bank statement is open in Safari (Harbor Bank). A ledger with the columns Date, Description, Category and Amount is open in Numbers.',
			'Enter every transaction from the statement into the ledger, one per row under the header: the date, the description exactly as on the statement, the category, and the amount as a number (negative for money out, no currency sign).',
			`Categories: ${categoryRules.map(([c, re]) => `${c} (${re.source.replace(/[\\^$]/g, '').replace(/\|/g, ' or ')})`).join('; ')}.`,
			'After the last transaction, add a row with "Total" in the Description column and the sum of the Amount column in the Amount column.',
			`Then export the ledger as CSV to ${workDir}/ledger-export.csv (File > Export To > CSV) and say "done".`,
			'Only work in Safari and Numbers; leave every other window alone.',
		].join(' '),
		check() {
			const file = findExport(workDir, 'ledger-export');
			if (!file) {
				return {
					score: 0, max: transactions.length + 1, pass: false, problems: ['no exported CSV'],
				};
			}

			return checkLedger(parseCsv(readFileSync(file, 'utf8')));
		},
	}, vendorsTask({
		workDir,
		open: (url) => sh('open', ['-a', 'Safari', url, '--args', '-ApplePersistenceIgnoreState', 'YES']),
	}), helpdeskTask({
		workDir,
		open: (url) => sh('open', ['-a', 'Safari', url, '--args', '-ApplePersistenceIgnoreState', 'YES']),
	})];
}
