/* eslint-disable camelcase -- vendor fields are the HTML form field names */
// A2-vendors: an admin web form with many labelled controls (text fields, selects, radios,
// checkboxes). It's the kind of screen where a small local policy should be able to do most
// single steps ("type the tax ID", "choose Net 30"), so it measures what Claude alone costs there.
//
// A local HTTP server serves the admin and keeps the vendors; the check reads what it stored.
import {
	mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';

export const port = 47_811;
export const adminUrl = `http://127.0.0.1:${port}/vendors`;

export const countries = ['Australia', 'Canada', 'France', 'Germany', 'India', 'Ireland', 'Japan', 'Mexico', 'Netherlands', 'New Zealand', 'Philippines', 'Singapore', 'Spain', 'Sweden', 'United Kingdom', 'United States'];
export const currencies = ['AUD', 'CAD', 'EUR', 'GBP', 'INR', 'JPY', 'MXN', 'NZD', 'PHP', 'SEK', 'SGD', 'USD'];
export const terms = ['Due on receipt', 'Net 15', 'Net 30', 'Net 60'];
export const methods = ['ACH', 'Wire', 'Check', 'Card'];
export const categories = ['Contractors', 'Hosting', 'Marketing', 'Office supplies', 'Professional services', 'Software', 'Travel'];

/** Field name -> label shown on the form, in form order. */
export const fields = [
	['legal_name', 'Legal name'],
	['display_name', 'Display name'],
	['email', 'Billing email'],
	['phone', 'Phone'],
	['tax_id', 'Tax ID'],
	['country', 'Country'],
	['currency', 'Currency'],
	['terms', 'Payment terms'],
	['method', 'Payment method'],
	['category', 'Default expense category'],
	['is_1099', '1099 contractor'],
	['po_required', 'Purchase order required'],
	['notes', 'Notes'],
];

export const initialVendors = () => [
	{
		id: 1, legal_name: 'Acme Supplies LLC', display_name: 'Acme Supplies', email: 'ap@acmesupplies.com', phone: '+1 415 555 0142', tax_id: '84-1234567', country: 'United States', currency: 'USD', terms: 'Net 30', method: 'ACH', category: 'Office supplies', is_1099: true, po_required: false, notes: '',
	},
	{
		id: 2, legal_name: 'Blue Harbor Logistics Pty Ltd', display_name: 'Blue Harbor', email: 'accounts@blueharbor.com.au', phone: '+61 2 5550 1188', tax_id: '51 824 753 556', country: 'Australia', currency: 'AUD', terms: 'Net 15', method: 'Wire', category: 'Professional services', is_1099: false, po_required: true, notes: '',
	},
];

/** What the agent is asked to add (all fields given), and the one edit. */
export const newVendors = [
	{
		legal_name: 'Lumen Cloud GmbH', display_name: 'Lumen Cloud', email: 'billing@lumencloud.de', phone: '+49 30 5550 7712', tax_id: 'DE298471635', country: 'Germany', currency: 'EUR', terms: 'Net 30', method: 'Wire', category: 'Hosting', is_1099: false, po_required: true, notes: 'Annual contract, renews March',
	},
	{
		legal_name: 'Maria Santos', display_name: 'Maria Santos (design)', email: 'maria@santos.design', phone: '+63 917 555 0199', tax_id: '412-583-907-000', country: 'Philippines', currency: 'USD', terms: 'Net 15', method: 'Wire', category: 'Contractors', is_1099: false, po_required: false, notes: 'Invoices monthly',
	},
	{
		legal_name: 'Kestrel Print & Signs Inc.', display_name: 'Kestrel Print', email: 'invoices@kestrelprint.ca', phone: '+1 604 555 0123', tax_id: '873215649RT0001', country: 'Canada', currency: 'CAD', terms: 'Due on receipt', method: 'Card', category: 'Marketing', is_1099: false, po_required: false, notes: '',
	},
];

export const edit = {display_name: 'Acme Supplies', changes: {terms: 'Net 60', method: 'Check', is_1099: false}};

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({
	'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[c]);

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)} - Ledgerly Admin</title>
<style>body{font:15px -apple-system,Segoe UI,sans-serif;margin:0}header{background:#1f2937;color:#fff;padding:12px 32px}main{padding:24px 32px;max-width:760px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}
form .row{display:flex;align-items:center;margin:8px 0}form label.f{width:220px}input[type=text],input[type=email],select,textarea{font:inherit;padding:4px 6px;width:320px}
.radios label{margin-right:14px}.err{color:#b91c1c}.ok{color:#15803d}button,a.btn{font:inherit;padding:6px 14px;margin-right:8px}</style>
</head><body><header><b>Ledgerly Admin</b> &middot; Payables</header><main>${body}</main></body></html>`;

function listPage(vendors, message = '') {
	const rows = vendors.map((v) => `<tr><td><a href="/vendors/${v.id}">${esc(v.display_name)}</a></td><td>${esc(v.country)}</td><td>${esc(v.currency)}</td><td>${esc(v.terms)}</td><td>${esc(v.method)}</td></tr>`).join('');
	return page('Vendors', `<h1>Vendors</h1>${message ? `<p class="ok">${esc(message)}</p>` : ''}
<p><a class="btn" href="/vendors/new">New vendor</a></p>
<table><thead><tr><th>Vendor</th><th>Country</th><th>Currency</th><th>Terms</th><th>Method</th></tr></thead><tbody>${rows}</tbody></table>`);
}

function formPage(v, errors = []) {
	const text = (name, label, type = 'text') => `<div class="row"><label class="f" for="${name}">${label}</label><input type="${type}" id="${name}" name="${name}" value="${esc(v[name] ?? '')}"></div>`;
	const select = (name, label, options) => `<div class="row"><label class="f" for="${name}">${label}</label><select id="${name}" name="${name}"><option value="">Choose…</option>${options.map((o) => `<option${v[name] === o ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select></div>`;
	const radios = (name, label, options) => `<div class="row" role="radiogroup" aria-label="${label}"><span class="f" style="width:220px">${label}</span><span class="radios">${options.map((o, i) => `<label><input type="radio" id="${name}_${i}" name="${name}" value="${esc(o)}"${v[name] === o ? ' checked' : ''}> ${esc(o)}</label>`).join('')}</span></div>`;
	const check = (name, label) => `<div class="row"><label class="f" for="${name}">${label}</label><input type="checkbox" id="${name}" name="${name}" value="1"${v[name] ? ' checked' : ''}></div>`;
	const title = v.id ? `Edit ${v.display_name}` : 'New vendor';
	return page(title, `<h1>${esc(title)}</h1>${errors.length > 0 ? `<p class="err">${errors.map(esc).join('<br>')}</p>` : ''}
<form method="post" action="${v.id ? `/vendors/${v.id}` : '/vendors'}">
${text('legal_name', 'Legal name')}${text('display_name', 'Display name')}${text('email', 'Billing email', 'email')}${text('phone', 'Phone')}${text('tax_id', 'Tax ID')}
${select('country', 'Country', countries)}${select('currency', 'Currency', currencies)}${radios('terms', 'Payment terms', terms)}${select('method', 'Payment method', methods)}
${select('category', 'Default expense category', categories)}${check('is_1099', '1099 contractor')}${check('po_required', 'Purchase order required')}
<div class="row"><label class="f" for="notes">Notes</label><textarea id="notes" name="notes" rows="3">${esc(v.notes ?? '')}</textarea></div>
<p><button type="submit">Save vendor</button><a class="btn" href="/vendors">Cancel</a></p></form>`);
}

/** Form body -> vendor fields, and what's wrong with it. */
export function fromForm(params) {
	const v = {};
	for (const [name] of fields) {
		v[name] = name === 'is_1099' || name === 'po_required' ? params.get(name) === '1' : (params.get(name) ?? '').trim();
	}

	const errors = [];
	for (const name of ['legal_name', 'display_name', 'email', 'country', 'currency', 'terms', 'method', 'category']) {
		if (!v[name]) {
			errors.push(`${fields.find(([n]) => n === name)[1]} is required`);
		}
	}

	return {v, errors};
}

/** Start the admin; vendors are written to `store` after every change. Resolves to {url, close}. */
export function startAdmin(store, listenPort = port) {
	const vendors = initialVendors();
	const save = () => writeFileSync(store, JSON.stringify(vendors, null, 1));
	save();
	const server = createServer((req, res) => {
		const send = (status, html, headers = {}) => {
			res.writeHead(status, {'content-type': 'text/html; charset=utf-8', ...headers});
			res.end(html);
		};

		const url = new URL(req.url, adminUrl);
		const id = /^\/vendors\/(\d+)$/.exec(url.pathname)?.[1];
		const existing = id ? vendors.find((x) => x.id === Number(id)) : undefined;
		if (req.method === 'GET') {
			if (url.pathname === '/' || url.pathname === '/vendors') {
				return send(200, listPage(vendors, url.searchParams.get('saved') ? `Saved ${url.searchParams.get('saved')}.` : ''));
			}

			if (url.pathname === '/vendors/new') {
				return send(200, formPage({}));
			}

			return existing ? send(200, formPage(existing)) : send(404, page('Not found', '<h1>Not found</h1>'));
		}

		let body = '';
		req.on('data', (d) => {
			body += d;
		});
		req.on('end', () => {
			const {v, errors} = fromForm(new URLSearchParams(body));
			if (url.pathname !== '/vendors' && !existing) {
				return send(404, page('Not found', '<h1>Not found</h1>'));
			}

			if (errors.length > 0) {
				return send(422, formPage({...v, id: existing?.id}, errors));
			}

			if (existing) {
				Object.assign(existing, v);
			} else {
				vendors.push({id: Math.max(...vendors.map((x) => x.id)) + 1, ...v});
			}

			save();
			send(303, '', {location: `/vendors?saved=${encodeURIComponent(v.display_name)}`});
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(listenPort, '127.0.0.1', () => resolve({
			url: `http://127.0.0.1:${server.address().port}/vendors`,
			close: () => new Promise((r) => {
				server.closeAllConnections();
				server.close(r);
			}),
		}));
	});
}

const norm = (x) => (typeof x === 'string' ? x.trim().toLowerCase().replace(/[‘’]/g, '\'') : x);

/** Score the stored vendors: one point per field of each new vendor, per changed field of the edit, and none for collateral damage. */
export function checkVendors(stored) {
	const problems = [];
	let score = 0;
	const max = (newVendors.length * fields.length) + Object.keys(edit.changes).length + 1;
	for (const want of newVendors) {
		const matches = stored.filter((v) => norm(v.legal_name) === norm(want.legal_name));
		if (matches.length === 0) {
			problems.push(`missing ${want.legal_name}`);
			continue;
		}

		if (matches.length > 1) {
			problems.push(`${want.legal_name} saved ${matches.length} times`);
		}

		const got = matches.at(-1);
		for (const [name] of fields) {
			if (norm(got[name]) === norm(want[name])) {
				score += 1;
			} else {
				problems.push(`${want.display_name}: ${name} is ${JSON.stringify(got[name])}`);
			}
		}
	}

	const acme = stored.find((v) => v.id === 1);
	const before = initialVendors()[0];
	for (const [name, value] of Object.entries(edit.changes)) {
		if (acme?.[name] === value) {
			score += 1;
		} else {
			problems.push(`Acme: ${name} is ${JSON.stringify(acme?.[name])}`);
		}
	}

	// The rest of Acme, and Blue Harbor, must be untouched
	const untouched = [
		...fields.map(([n]) => n).filter((n) => !(n in edit.changes)).map((n) => [acme, before, n]),
		...fields.map(([n]) => [stored.find((v) => v.id === 2), initialVendors()[1], n]),
	].filter(([got, was, n]) => got?.[n] !== was[n]);
	if (untouched.length === 0) {
		score += 1;
	} else {
		problems.push(`changed by mistake: ${untouched.map(([got, , n]) => `${got?.display_name}.${n}`).join(', ')}`);
	}

	const extra = stored.length - initialVendors().length - newVendors.length;
	if (extra > 0) {
		problems.push(`${extra} extra vendor(s)`);
	}

	return {
		score, max, pass: score === max && extra <= 0, problems,
	};
}

const describe = (v) => fields.map(([name, label]) => {
	const value = v[name];
	if (typeof value === 'boolean') {
		return `${label}: ${value ? 'yes' : 'no'}`;
	}

	return value ? `${label}: "${value}"` : `${label}: (leave empty)`;
}).join('; ');

export function vendorsPrompt() {
	return [
		`The Ledgerly Admin vendors page is open in Safari (${adminUrl}).`,
		`Add these ${newVendors.length} vendors with New vendor, filling in every field exactly as given, and save each one:`,
		...newVendors.map((v, i) => `(${i + 1}) ${describe(v)}.`),
		`Then open the existing vendor ${edit.display_name} and change it: Payment terms to ${edit.changes.terms}, Payment method to ${edit.changes.method}, and untick 1099 contractor; leave its other fields as they are, and save.`,
		'Say "done" when finished. Only work in Safari; leave every other window alone.',
	].join(' ');
}

export function vendorsTask({workDir, browser = {name: 'Safari', process: 'Safari'}, open}) {
	const store = join(workDir, 'vendors.json');
	let admin;
	return {
		id: 'A2-vendors',
		title: 'Add three vendors and edit one in an admin web form (Safari)',
		apps: [browser],
		async setup() {
			rmSync(workDir, {recursive: true, force: true});
			mkdirSync(workDir, {recursive: true});
			admin = await startAdmin(store);
			open(adminUrl);
		},
		prompt: vendorsPrompt(),
		async teardown() {
			await admin?.close();
			admin = undefined;
		},
		check: () => checkVendors(JSON.parse(readFileSync(store, 'utf8'))),
	};
}
