// A3-helpdesk: the same small decision made over and over. A helpdesk lists 30 tickets over three
// pages; two rules say which to close and which to escalate, and the rest must be left alone. It's
// the kind of job a loop does well (read each row, decide, click its button), so it shows whether
// an agent scripts repetitive work or does it a call at a time.
//
// A local HTTP server serves the helpdesk and keeps the tickets; the check reads what it stored.
import {
	mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';

export const port = 47_812;
export const deskUrl = `http://127.0.0.1:${port}/tickets`;
export const perPage = 10;

/** [subject, customer, plan, age in days, status]. Near misses on purpose: a young refund, a Pending Enterprise ticket, "refurbished". */
const rows = [
	['Refund for duplicate charge', 'Dana Whitfield', 'Pro', 12, 'Open'],
	['Cannot export CSV report', 'Orbital Freight', 'Enterprise', 6, 'Open'],
	['Password reset email not arriving', 'Sam Okafor', 'Free', 2, 'Open'],
	['Request refund after cancellation', 'Lena Park', 'Pro', 9, 'Pending'],
	['SSO login loop', 'Halcyon Health', 'Enterprise', 4, 'Open'],
	['Refund for annual plan', 'Marco Bellini', 'Pro', 5, 'Open'],
	['Dashboard slow to load', 'Quanta Retail', 'Enterprise', 2, 'Open'],
	['Invoice address change', 'Priya Natarajan', 'Free', 14, 'Open'],
	['Refurbished device warranty', 'Tom Reyes', 'Pro', 20, 'Open'],
	['API rate limit questions', 'Northwind Labs', 'Enterprise', 8, 'Pending'],
	['Charged twice, need a refund', 'Aisha Rahman', 'Free', 8, 'Open'],
	['Webhook deliveries failing', 'Brightline Media', 'Enterprise', 11, 'Open'],
	['How do I add a teammate?', 'Chris Albright', 'Free', 1, 'Open'],
	['Partial refund for downtime', 'Kestrel Systems', 'Enterprise', 15, 'Open'],
	['Mobile app crashes on start', 'Jonah Weiss', 'Pro', 3, 'Open'],
	['Data residency in the EU', 'Vellum Bank', 'Enterprise', 5, 'Open'],
	['Refund status?', 'Grace Liu', 'Pro', 7, 'Open'],
	['Change billing currency', 'Felix Moreau', 'Pro', 10, 'Pending'],
	['Audit log missing entries', 'Cobalt Insurance', 'Enterprise', 3, 'Open'],
	['Typo in welcome email', 'Rosa Jimenez', 'Free', 30, 'Open'],
	['Refund not received yet', 'Ivan Petrov', 'Free', 21, 'Pending'],
	['Bulk import times out', 'Meridian Group', 'Enterprise', 9, 'Open'],
	['Dark mode request', 'Hana Sato', 'Pro', 4, 'Open'],
	['SAML certificate rotation', 'Aster Pharma', 'Enterprise', 1, 'Open'],
	['Cancel and refund my trial upgrade', 'Owen Clarke', 'Pro', 13, 'Open'],
	['Seats count looks wrong', 'Pinecrest Schools', 'Enterprise', 7, 'Open'],
	['Notification emails too frequent', 'Leah Fischer', 'Free', 6, 'Open'],
	['Refund for unused seats', 'Summit Analytics', 'Enterprise', 4, 'Open'],
	['Export to PDF is blank', 'Nadia Haddad', 'Pro', 18, 'Open'],
	['Custom domain verification', 'Larkspur Studio', 'Enterprise', 10, 'Pending'],
];

export const initialTickets = () => rows.map(([subject, customer, plan, age, status], i) => ({
	id: `T-${1041 + i}`, subject, customer, plan, age, status,
}));

/** The rules, as given to the agent and used to check it. Close wins when both apply. */
export const rules = [
	'Close every ticket whose subject mentions a refund ("refund" in any form) and that is more than 7 days old, whatever its status.',
	'Escalate every ticket from an Enterprise customer that is Open and more than 3 days old.',
	'Leave every other ticket as it is. If a ticket matches both rules, close it.',
];

export function expectedStatus(t) {
	if (/\brefund/i.test(t.subject) && t.age > 7) {
		return 'Closed';
	}

	if (t.plan === 'Enterprise' && t.status === 'Open' && t.age > 3) {
		return 'Escalated';
	}

	return t.status;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({
	'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[c]);

function listPage(tickets, pageNo, message = '') {
	const pages = Math.ceil(tickets.length / perPage);
	const shown = tickets.slice((pageNo - 1) * perPage, pageNo * perPage);
	const button = (t, action, label) => `<form method="post" action="/tickets/${t.id}/${action}?page=${pageNo}" style="display:inline"><button type="submit" aria-label="${label} ${t.id}">${label}</button></form>`;
	const body = shown.map((t) => `<tr><td>${t.id}</td><td>${esc(t.subject)}</td><td>${esc(t.customer)}</td><td>${t.plan}</td><td>${t.age} days</td><td>${t.status}</td><td>${t.status === 'Open' || t.status === 'Pending' ? `${button(t, 'close', 'Close')} ${button(t, 'escalate', 'Escalate')}` : ''}</td></tr>`).join('');
	const nav = `<p>Page ${pageNo} of ${pages} ${pageNo > 1 ? `<a href="/tickets?page=${pageNo - 1}">Previous page</a>` : ''} ${pageNo < pages ? `<a href="/tickets?page=${pageNo + 1}">Next page</a>` : ''}</p>`;
	return `<!doctype html><html><head><meta charset="utf-8"><title>Tickets - Beacon Helpdesk</title>
<style>body{font:15px -apple-system,Segoe UI,sans-serif;margin:0}header{background:#0f3b5f;color:#fff;padding:12px 32px}main{padding:20px 32px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:5px 8px;text-align:left}.ok{color:#15803d}button{font:inherit;padding:2px 10px}</style>
</head><body><header><b>Beacon Helpdesk</b> &middot; Support queue</header><main><h1>Tickets</h1>${message ? `<p class="ok">${esc(message)}</p>` : ''}${nav}
<table><thead><tr><th>Ticket</th><th>Subject</th><th>Customer</th><th>Plan</th><th>Age</th><th>Status</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table>${nav}</main></body></html>`;
}

/** Start the helpdesk; tickets are written to `store` after every change. Resolves to {url, close}. */
export function startDesk(store, listenPort = port) {
	const tickets = initialTickets();
	const save = () => writeFileSync(store, JSON.stringify(tickets, null, 1));
	save();
	const server = createServer((req, res) => {
		const url = new URL(req.url, deskUrl);
		const pageNo = Math.min(Math.max(Number(url.searchParams.get('page')) || 1, 1), Math.ceil(tickets.length / perPage));
		if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/tickets')) {
			res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
			res.end(listPage(tickets, pageNo, url.searchParams.get('done') ?? ''));
			return;
		}

		const m = /^\/tickets\/(T-\d+)\/(close|escalate)$/.exec(url.pathname);
		const t = m && tickets.find((x) => x.id === m[1]);
		if (req.method !== 'POST' || !t) {
			res.writeHead(404);
			res.end('Not found');
			return;
		}

		req.resume();
		req.on('end', () => {
			t.status = m[2] === 'close' ? 'Closed' : 'Escalated';
			t.changes = (t.changes ?? 0) + 1;
			save();
			res.writeHead(303, {location: `/tickets?page=${pageNo}&done=${encodeURIComponent(`${t.id} ${t.status.toLowerCase()}.`)}`});
			res.end();
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(listenPort, '127.0.0.1', () => resolve({
			url: `http://127.0.0.1:${server.address().port}/tickets`,
			close: () => new Promise((r) => {
				server.closeAllConnections();
				server.close(r);
			}),
		}));
	});
}

/** One point per ticket left in the status the rules give it. */
export function checkTickets(stored) {
	const problems = [];
	let score = 0;
	for (const start of initialTickets()) {
		const now = stored.find((t) => t.id === start.id);
		const want = expectedStatus(start);
		if (now?.status === want) {
			score += 1;
		} else {
			problems.push(`${start.id} (${start.subject}): ${now?.status ?? 'missing'}, should be ${want}`);
		}
	}

	return {
		score, max: initialTickets().length, pass: score === initialTickets().length, problems,
	};
}

export function helpdeskPrompt() {
	return [
		`The Beacon Helpdesk ticket list is open in Safari (${deskUrl}). It shows ${perPage} tickets a page over several pages (Next page at the bottom); each row has Close and Escalate buttons.`,
		'Go through every ticket on every page and apply these rules:',
		...rules,
		'Say "done" when finished. Only work in Safari; leave every other window alone.',
	].join(' ');
}

export function helpdeskTask({workDir, browser = {name: 'Safari', process: 'Safari'}, open}) {
	const store = join(workDir, 'tickets.json');
	let desk;
	return {
		id: 'A3-helpdesk',
		title: 'Close and escalate tickets by two rules, over three pages (Safari)',
		apps: [browser],
		async setup() {
			rmSync(workDir, {recursive: true, force: true});
			mkdirSync(workDir, {recursive: true});
			desk = await startDesk(store);
			open(deskUrl);
		},
		prompt: helpdeskPrompt(),
		async teardown() {
			await desk?.close();
			desk = undefined;
		},
		check: () => checkTickets(JSON.parse(readFileSync(store, 'utf8'))),
	};
}
