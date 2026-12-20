#!/usr/bin/env node
/* eslint-disable camelcase */
// Official computer use, through the Claude desktop app: the same tasks (tasks.mjs) and checks as
// run.mjs, but the job is typed into a new chat in the desktop app, whose own computer use does the
// work. This server is used only to type the prompt and to read the app's accessibility tree, without
// touching the screen, until the reply has finished. Only time and the check are recorded: the app
// shows no tokens or cost.
//
//   npm run build && node bench/work/desktop.mjs [--reps 3] [--only A1] [--out DIR] [--timeout-min 20]
//
// Set up the app first, by hand: signed in, computer use on (Full control, Accessibility and
// Screen Recording granted), and a new chat on the model to test with permission mode Auto.
// Don't touch the screen during a run; Esc stops Claude's computer use.
import {
	appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import {connect} from './official.mjs';
import {macTasks, sh} from './tasks.mjs';

const arg = (name, fallback) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > 0 ? process.argv[i + 1] : fallback;
};

const reps = Number(arg('reps', '3'));
const only = arg('only')?.split(',');
const timeoutMs = Number(arg('timeout-min', '20')) * 60_000;
const outDir = arg('out', mkdtempSync(join(tmpdir(), 'cu-desktop-bench-')));
mkdirSync(outDir, {recursive: true});
const resultsPath = join(outDir, 'results.jsonl');
const workDir = join(homedir(), 'cu-bench-work');
const sleep = async (ms) => new Promise((r) => {
	setTimeout(r, ms);
});

const running = (app) => Boolean(sh('pgrep', ['-x', app.process]));
const quit = (app) => sh('pkill', ['-x', app.process]);
const log = (s) => console.error(`${new Date().toISOString().slice(11, 19)} ${s}`);

/** The Claude app's window outline as text, or undefined if it can't be read just now (hidden, busy). */
async function claudeTree(call) {
	try {
		const content = await call({action: 'ui_tree', app: 'Claude'});
		return content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
	} catch {
		return undefined;
	}
}

/** Whether a reply is in progress: the app shows a Stop button while Claude works. */
async function stopShown(call) {
	try {
		return (await matches(call, 'Stop', 'button')).length > 0;
	} catch {
		return undefined;
	}
}

async function send(call, prompt) {
	await call({action: 'focus_app', app: 'Claude'});
	await sleep(500);
	await call({action: 'key', text: 'cmd+n'});
	await sleep(1500);
	// Feature tours and notices open as dialogs over the chat; Esc closes them without choosing anything
	for (let i = 0; i < 3; i++) {
		// eslint-disable-next-line no-await-in-loop
		const tree = await claudeTree(call);
		if (!tree?.includes('group:applicationdialog')) {
			break;
		}

		// eslint-disable-next-line no-await-in-loop
		await call({action: 'key', text: 'Escape'});
		// eslint-disable-next-line no-await-in-loop
		await sleep(700);
	}

	// The composer reads as covered by its own editor layer, so click where find says it is
	const box = (await matches(call, 'Write your prompt to Claude', 'textarea'))[0];
	if (!box) {
		throw new Error('No composer in the Claude app: is a chat open?');
	}

	await call({action: 'left_click', coordinate: box.center});
	await call({action: 'clipboard_set', text: prompt});
	await call({action: 'key', text: 'cmd+a'});
	await call({action: 'key', text: 'cmd+v'});
	await sleep(500);
	// Send, then check the composer emptied; the button moves as the composer grows, so look it up each try
	for (let attempt = 0; attempt < 3; attempt++) {
		// eslint-disable-next-line no-await-in-loop
		await sleep(700);
		// eslint-disable-next-line no-await-in-loop
		const sendButton = (await matches(call, 'Send message', 'button'))[0];
		// eslint-disable-next-line no-await-in-loop
		await (attempt < 2 && sendButton ? call({action: 'left_click', coordinate: sendButton.center}) : call({action: 'key', text: 'Return'}));
		for (let i = 0; i < 6; i++) {
			// eslint-disable-next-line no-await-in-loop
			await sleep(500);
			// eslint-disable-next-line no-await-in-loop
			const tree = await claudeTree(call);
			if (tree && /textarea "Write your prompt to Claude"(?! value="[^"])/.test(tree)) {
				return;
			}
		}
	}

	throw new Error('The prompt is still in the composer: not sent (a notice or dialog in the way?)');
}

/** What find returns for text in the Claude app (AX only with a role, so it never looks at the screen). */
async function matches(call, text, role) {
	const content = await call({
		action: 'find', app: 'Claude', text, role,
	});
	return JSON.parse(content.find((c) => c.type === 'text').text).matches ?? [];
}

/** The app's buttons right now, for learning what it shows while working. */
async function buttons(call) {
	const tree = await claudeTree(call);
	return tree?.split('\n').filter((l) => /^\s*button /.test(l)).map((l) => l.trim().replace(/ @.*/, ''));
}

async function runOne(call, task, rep) {
	for (const app of task.apps) {
		quit(app);
	}

	await sleep(1500);
	await task.setup();
	await sleep(4000);
	const runDir = mkdtempSync(join(outDir, `${task.id}-desktop-`));
	const t0 = Date.now();
	await send(call, task.prompt);
	log(`${task.id} #${rep}: sent`);
	// Done once the Stop button has gone for two reads in a row (after it showed, or after 20 s)
	let seen = false;
	let goneReads = 0;
	let timedOut = false;
	let askedAt;
	let asks = 0;
	let waitedMs = 0;
	const polls = [];
	for (;;) {
		// eslint-disable-next-line no-await-in-loop
		await sleep(3000);
		const elapsed = Date.now() - t0;
		// eslint-disable-next-line no-await-in-loop
		const stop = await stopShown(call);
		// An access request (apps for this session) is the user's to answer: say so, once
		// eslint-disable-next-line no-await-in-loop
		const asking = (await matches(call, 'Needs your input', 'button')).length > 0 || (await matches(call, 'Allow for this session', 'button')).length > 0;
		if (asking && askedAt === undefined) {
			askedAt = elapsed;
			asks += 1;
			log(`${task.id} #${rep}: NEEDS YOU (${asks}): Claude is waiting for your answer in the app`);
		} else if (!asking && askedAt !== undefined) {
			waitedMs += elapsed - askedAt;
			log(`${task.id} #${rep}: answered after ${Math.round((elapsed - askedAt) / 1000)} s`);
			askedAt = undefined;
		}

		// eslint-disable-next-line no-await-in-loop
		polls.push({at: elapsed, stop, buttons: polls.length % 5 === 0 ? await buttons(call) : undefined});
		if (stop === true) {
			seen = true;
			goneReads = 0;
		} else if (stop === false && seen) {
			goneReads += 1;
		}

		if (goneReads >= 2) {
			break;
		}

		if (elapsed > timeoutMs) {
			timedOut = true;
			break;
		}
	}

	// The reply ended up to two polls (~6 s) before we noticed; count from the first of those reads
	const lastStop = polls.findLast((p) => p.stop === true);
	const wallMs = (lastStop ? polls[polls.indexOf(lastStop) + 1]?.at : undefined) ?? (Date.now() - t0);
	await sleep(1500);
	let checked;
	try {
		checked = task.check();
	} catch (error) {
		checked = {
			score: 0, max: 1, pass: false, problems: [`check failed: ${error.message}`],
		};
	}

	const tree = await claudeTree(call);
	writeFileSync(join(runDir, 'polls.json'), JSON.stringify(polls));
	if (tree) {
		writeFileSync(join(runDir, 'claude-window.txt'), tree);
	}

	const record = {
		task: task.id,
		condition: 'desktop',
		rep,
		pass: checked.pass,
		score: `${checked.score}/${checked.max}`,
		problems: checked.problems.slice(0, 8),
		wall_s: Math.round(wallMs / 100) / 10,
		stop_seen: seen,
		// Time spent waiting for the user to answer an access request, included in wall_s
		asks,
		waiting_s: Math.round((waitedMs + (askedAt === undefined ? 0 : wallMs - askedAt)) / 100) / 10,
		timed_out: timedOut || undefined,
		run_dir: runDir,
	};
	appendFileSync(resultsPath, `${JSON.stringify(record)}\n`);
	console.error(`${record.pass ? 'PASS' : 'FAIL'} ${task.id} desktop #${rep}: ${record.score}, ${record.wall_s} s${seen ? '' : ' (never saw Stop)'}${record.problems.length > 0 ? ` | ${record.problems.slice(0, 3).join('; ')}` : ''}`);
	for (const app of task.apps) {
		quit(app);
	}

	await task.teardown?.();
	return record;
}

const tasks = macTasks({workDir}).filter((t) => !only || only.some((o) => t.id.startsWith(o)));
const busy = [...new Set(tasks.flatMap((t) => t.apps).filter((a) => running(a)).map((a) => a.name))];
if (busy.length > 0) {
	console.error(`Not starting: ${busy.join(', ')} already running. The bench quits its apps between runs, so save and quit them first.`);
	process.exit(2);
}

if (!existsSync('/Applications/Claude.app')) {
	console.error('Needs the Claude desktop app.');
	process.exit(2);
}

console.error(`results: ${resultsPath}`);
const {client, call} = await connect();
try {
	for (let rep = 1; rep <= reps; rep++) {
		for (const task of tasks) {
			// eslint-disable-next-line no-await-in-loop
			await runOne(call, task, rep);
		}
	}
} finally {
	await client.close();
}
