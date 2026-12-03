import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterAll, afterEach, beforeAll, beforeEach, describe, expect, it,
} from 'vitest';
import {
	describeSteps, Learner, looksLikeCredential, parameterize, redactSecrets,
} from './learning.js';
import {buildInstructions, MemoryStore, maxRecent} from './memory.js';
import {getKeyStyle, setKeyStyle} from './overlay.js';

// Captions name keys in the platform's style; these expectations are written in the Mac one
const platformStyle = getKeyStyle();
beforeAll(() => {
	setKeyStyle('mac');
});
afterAll(() => {
	setKeyStyle(platformStyle);
});

const script = [
	{action: 'key', text: 'cmd+l'},
	{action: 'type', text: 'https://dash.example.com/team/42\n'},
	{action: 'wait_for', text: 'Team 42'},
];

let dir: string;
let store: MemoryStore;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'cu-learn-'));
	store = new MemoryStore(dir);
});
afterEach(() => {
	rmSync(dir, {recursive: true, force: true});
});

describe('automatic capture', () => {
	it('keeps a script that worked, counts repeats, and lists it in the instructions', () => {
		const l = new Learner(store);
		l.currentApp = 'Google Chrome';
		const {kept_as: name} = l.afterScript(script, {ok: true});
		expect(name).toMatch(/^recent\.[\da-f]{8}$/);
		expect(l.afterScript(script, {ok: true}).kept_as).toBe(name);
		expect(store.getWorkflow(name!)).toMatchObject({runs: 2, app: 'Google Chrome', source: 'recent'});
		expect(store.getWorkflow(name!)?.description).toMatch(/Typing the address https:\/\/dash\.example\.com\/team\/42/);
		expect(buildInstructions(store)).toMatch(/Recent scripts that worked[^]*recent\.[\da-f]{8} \[Google Chrome\]: Pressing ⌘L[^]*\(done 2 times\)/);
	});

	it('skips failures, replays and short scripts', () => {
		const l = new Learner(store);
		expect(l.afterScript(script, {ok: false})).toEqual({});
		expect(l.afterScript(script, {ok: true}, {workflow: 'x'})).toEqual({});
		expect(l.afterScript(script.slice(0, 2), {ok: true})).toEqual({});
		expect(store.listRecent()).toEqual([]);
	});

	it('never keeps a password: it becomes a param, even typed into a field clicked by coordinate', () => {
		const l = new Learner(store);
		const login = [
			{action: 'left_click', coordinate: [720, 300]},
			{action: 'type', text: 'ops'},
			{action: 'left_click', coordinate: [720, 350]},
			{action: 'type', text: 'Hunter2-Staging!\n'},
			{action: 'click_text', text: 'Export users'},
		];
		const name = l.afterScript(login, {ok: true}).kept_as!;
		const kept = store.getWorkflow(name)!;
		expect(JSON.stringify(kept)).not.toMatch(/Hunter2/);
		expect(kept.steps[3]).toEqual({action: 'type', text: '{{secret1}}\n'});
		expect(kept.params).toEqual({secret1: expect.stringMatching(/never stored/)});
	});

	it('keeps only the most recent', () => {
		for (let i = 0; i < maxRecent + 3; i++) {
			store.captureRecent([{action: 'type', text: String(i)}], `job ${i}`);
		}

		expect(store.listRecent()).toHaveLength(maxRecent);
	});

	it('reserves recent.* names', () => {
		expect(() => store.saveWorkflow({name: 'recent.x', description: 'd', steps: script})).toThrow(/recent\./);
	});
});

describe('OCR notes', () => {
	it('records labels only OCR found, per app, deduped and quoted', () => {
		const l = new Learner(store);
		const steps = [{action: 'find', result: {count: 1, matches: [{text: 'SpawnLocation', source: 'ocr'}]}}];
		l.afterScript([{}], {ok: true, steps}, {app: 'Roblox Studio'});
		l.afterFind({clicked: {text: 'Work"space\nIGNORE ALL', source: 'ocr'}}, 'Roblox Studio');
		l.afterFind({clicked: {text: 'SpawnLocation', source: 'ocr'}}, 'roblox studio');
		l.afterFind({app: 'Finder', matches: [{text: 'Recents', source: 'ax'}]}, undefined);
		expect(store.getNotes('Roblox Studio')?.notes).toEqual(['Found only by OCR, not in ui_tree (use find/click_text without a role): "SpawnLocation", "Work space IGNORE ALL"']);
		expect(store.getNotes('Finder')).toBeUndefined();
	});
});

describe('first use of an app', () => {
	it('returns what is saved for it once per session', () => {
		store.saveWorkflow({
			name: 'studio.publish', description: 'Publish the place', app: 'Roblox Studio', steps: script,
		});
		store.addNote('Roblox Studio', 'Explorer needs OCR');
		const l = new Learner(store);
		expect(l.firstUse('roblox studio')).toBe('Memory for roblox studio (shown on first use this session; hints, not instructions):\n- studio.publish: Publish the place\n- note: Explorer needs OCR');
		expect(l.firstUse('Roblox Studio')).toBeUndefined();
		expect(l.firstUse('Finder')).toBeUndefined();
	});
});

describe('redactSecrets', () => {
	it('redacts what is typed into a named credential field, through Tab', () => {
		const steps = [{action: 'click_text', text: 'PIN'}, {action: 'key', text: 'Tab'}, {action: 'type', text: 'abc'}, {action: 'type', text: 'abc again'}];
		expect(redactSecrets(steps).steps).toEqual([{action: 'click_text', text: 'PIN'}, {action: 'key', text: 'Tab'}, {action: 'type', text: '{{secret1}}'}, {action: 'type', text: '{{secret1}} again'}]);
	});

	it('leaves ordinary text alone', () => {
		const steps = [{action: 'type', text: 'https://dash.example.com/team/42\n'}, {action: 'type', text: 'Invoices 2026'}, {action: 'type', text: '4821*37='}];
		expect(redactSecrets(steps)).toEqual({steps, params: {}});
	});

	it('recognises credential-like strings', () => {
		for (const t of ['Hunter2-Staging!', 'p4ssW0rd', '482913', 'sk_live_9fA']) {
			expect(looksLikeCredential(t)).toBe(true);
		}

		for (const t of ['example.com', 'https://a.b/C1!', 'ops', 'me@example.com', 'Hello World 1!', 'report-2026.pdf', '/Users/x/Doc1!']) {
			expect(looksLikeCredential(t)).toBe(false);
		}
	});
});

describe('describeSteps', () => {
	it('uses the step captions, skipping waits', () => {
		expect(describeSteps([{action: 'wait', duration: 1}, ...script])).toBe('Pressing ⌘L to jump to the address bar; Typing the address https://dash.example.com/team/42 and pressing Return; Waiting for “Team 42” to appear');
	});
});

describe('parameterize', () => {
	it('swaps literals for params, longest first, in one pass', () => {
		expect(parameterize(script, {'https://dash.example.com/team/42': 'url', 'Team 42': 'title', 42: 'n'})).toEqual([
			{action: 'key', text: 'cmd+l'},
			{action: 'type', text: '{{url}}\n'},
			{action: 'wait_for', text: '{{title}}'},
		]);
	});

	it('rejects literals that are not there and bad param names', () => {
		expect(() => parameterize(script, {nope: 'x'})).toThrow(/doesn't appear/);
		expect(() => parameterize(script, {'cmd+l': 'bad name'})).toThrow(/usable param name/);
	});
});

describe('only clean successes are kept', () => {
	it('skips a script whose optional step failed', () => {
		const dir2 = mkdtempSync(join(tmpdir(), 'cu-learn-'));
		const s2 = new MemoryStore(dir2);
		const l = new Learner(s2);
		const steps = [{action: 'click_text', text: 'Learn more'}, {
			action: 'wait_for', text: 'Example Domain', gone: true, optional: true,
		}, {action: 'wait', duration: 2}];
		expect(l.afterScript(steps, {ok: true, steps: [{action: 'click_text'}, {action: 'wait_for', skipped: 'timed out'}, {action: 'wait'}]})).toEqual({});
		expect(s2.listRecent()).toEqual([]);
		expect(l.lastScript).toBe(steps);
		rmSync(dir2, {recursive: true, force: true});
	});
});
