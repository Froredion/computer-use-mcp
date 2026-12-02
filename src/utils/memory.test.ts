import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {
	appSlug, buildInstructions, fillParams, formatNotes, MemoryStore, parseNotes, usedParams, workflowLine, type Workflow,
} from './memory.js';
import {checkWorkflowSteps} from '../tools/memory.js';

let dir: string;
let store: MemoryStore;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'cu-memory-'));
	store = new MemoryStore(dir);
});
afterEach(() => {
	rmSync(dir, {recursive: true, force: true});
});

const openUrl = [
	{action: 'key', text: 'cmd+l'},
	{action: 'type', text: '{{url}}\n'},
	{action: 'wait_for', text: '{{ expect }}', timeout: 15},
];

describe('placeholders', () => {
	it('lists and fills them in nested strings', () => {
		expect(usedParams(openUrl)).toEqual(['url', 'expect']);
		expect(fillParams(openUrl, {url: 'example.com', expect: 'Example Domain'}, {url: '', expect: ''})).toEqual([
			{action: 'key', text: 'cmd+l'},
			{action: 'type', text: 'example.com\n'},
			{action: 'wait_for', text: 'Example Domain', timeout: 15},
		]);
	});

	it('rejects missing and unknown parameters', () => {
		expect(() => fillParams(openUrl, {url: 'x'}, {url: 'the address', expect: 'text'})).toThrow(/Missing parameter\(s\): expect \(text\)/);
		expect(() => fillParams(openUrl, {url: 'x', expect: 'y', foo: 'z'}, {url: '', expect: ''})).toThrow(/Unknown parameter\(s\): foo/);
	});

	it('does not re-expand placeholders inside values', () => {
		expect(fillParams([{action: 'type', text: '{{a}}'}], {a: '{{a}}'}, {a: ''})).toEqual([{action: 'type', text: '{{a}}'}]);
	});
});

describe('workflows', () => {
	const wf = {
		name: 'Chrome.open_url', description: 'Open a URL in the front Chrome window', app: 'Google Chrome', params: {url: 'address', expect: 'text on the page'}, steps: openUrl,
	};

	it('saves, reads (case-insensitively), replaces and deletes', () => {
		expect(store.saveWorkflow(wf)).toEqual({replaced: false});
		expect(store.getWorkflow('chrome.open_url')?.steps).toEqual(openUrl);
		expect(store.saveWorkflow({...wf, description: 'v2'})).toEqual({replaced: true});
		expect(store.listWorkflows().map((w) => w.description)).toEqual(['v2']);
		expect(store.deleteWorkflow('CHROME.OPEN_URL')).toBe(true);
		expect(store.listWorkflows()).toEqual([]);
	});

	it('requires every placeholder to be described', () => {
		expect(() => store.saveWorkflow({...wf, params: {url: 'address'}})).toThrow(/{{expect}}/);
	});

	it('refuses names that could escape the folder', () => {
		expect(() => store.saveWorkflow({...wf, name: '../evil'})).toThrow(/must be/);
		expect(() => store.getWorkflow('a/b')).toThrow(/must be/);
	});

	it('keeps run counts across a replace and skips unreadable files', () => {
		store.saveWorkflow(wf);
		store.recordRun(wf.name, true);
		store.recordRun(wf.name, false);
		store.saveWorkflow(wf);
		expect(store.getWorkflow(wf.name)).toMatchObject({runs: 2, last_ok: false});
		writeFileSync(join(dir, 'workflows', 'broken.json'), '{nope');
		expect(store.listWorkflows()).toHaveLength(1);
	});

	it('checks steps with sample values when saving', () => {
		expect(() => {
			checkWorkflowSteps(openUrl, wf.params);
		}).not.toThrow();
		expect(() => {
			checkWorkflowSteps([{action: 'click_text'}], {});
		}).toThrow(/click_text/);
	});
});

describe('notes', () => {
	it('slugs app names', () => {
		expect(appSlug('Roblox Studio')).toBe('roblox-studio');
		expect(appSlug('RobloxStudio.exe')).toBe('robloxstudio');
		expect(appSlug('Café.app')).toBe('cafe');
		expect(() => appSlug('...')).toThrow();
	});

	it('adds, dedupes, lists and forgets', () => {
		expect(store.addNote('Roblox Studio', '  Explorer has no AX text;\n use OCR ')).toEqual({added: true, count: 1});
		expect(store.addNote('roblox studio', 'explorer has no ax text; use ocr')).toEqual({added: false, count: 1});
		store.addNote('Roblox Studio', 'Publish is File > Publish to Roblox (alt+p)');
		expect(store.getNotes('ROBLOX STUDIO')).toEqual({app: 'Roblox Studio', notes: ['Explorer has no AX text; use OCR', 'Publish is File > Publish to Roblox (alt+p)']});
		expect(store.forgetNotes('Roblox Studio', 'publish')).toEqual({removed: 1});
		expect(store.listNotes().map((n) => n.notes.length)).toEqual([1]);
		expect(store.forgetNotes('Roblox Studio')).toEqual({removed: 1});
		expect(store.getNotes('Roblox Studio')).toBeUndefined();
	});

	it('rejects empty and overlong notes', () => {
		expect(() => store.addNote('X', '  ')).toThrow(/empty/);
		expect(() => store.addNote('X', 'a'.repeat(301))).toThrow(/under 300/);
	});

	it('round-trips the file format, including hand edits', () => {
		expect(parseNotes(formatNotes('Finder', ['a', 'b']), 'finder')).toEqual({app: 'Finder', notes: ['a', 'b']});
		expect(parseNotes('* starred\nstray line\n- dashed', 'notes')).toEqual({app: 'notes', notes: ['starred', 'dashed']});
	});
});

describe('buildInstructions', () => {
	const workflow = (name: string, extra: Partial<Workflow> = {}): Workflow => ({
		name, description: `does ${name}`, steps: [], saved_at: '', ...extra,
	});

	it('says when nothing is learned yet', () => {
		const text = buildInstructions(store);
		expect(text).toMatch(/run_script/);
		expect(text).toMatch(/Nothing has been learned/);
	});

	it('lists working, used workflows first, then app notes', () => {
		const fake = {
			listWorkflows: () => [workflow('a'), workflow('b', {runs: 5}), workflow('c', {runs: 9, last_ok: false})],
			listNotes: () => [{app: 'Finder', notes: ['n1'], changed: 0}],
		};
		const text = buildInstructions(fake);
		expect(text).toMatch(/Other: b \(does b\); a \(does a\); c \(does c; failed last time, check it\)/);
		expect(text).toMatch(/Finder:\n- n1/);
	});

	it('lists workflows before notes, so a long note list never buries one', () => {
		const fake = {
			listWorkflows: () => [workflow('chrome.open_url', {app: 'Google Chrome'}), workflow('studio.publish', {app: 'Roblox Studio', runs: 3})],
			listNotes: () => [{app: 'Google Chrome', notes: ['cmd+l'], changed: 5}, {app: 'Roblox Studio', notes: ['use OCR'], changed: 1}],
		};
		const text = buildInstructions(fake);
		expect(text).toMatch(/Saved workflows[^\n]*\nRoblox Studio: studio\.publish \(does studio\.publish\)\nGoogle Chrome: chrome\.open_url \(does chrome\.open_url\)[^]*Notes about apps:\nGoogle Chrome:\n- cmd\+l\nRoblox Studio:\n- use OCR/);
	});

	it('stays within budget and names what it left out', () => {
		const fake = {
			listWorkflows: () => Array.from({length: 50}, (_, i) => workflow(`w${i}`)),
			listNotes: () => [{app: 'Big', notes: ['x'.repeat(500)], changed: 0}],
		};
		const text = buildInstructions(fake, 120);
		expect(text).toMatch(/and \d+ more/);
		expect(text).toMatch(/Also notes for: Big/);
	});

	it('survives an unreadable store', () => {
		const broken = {
			listWorkflows() {
				throw new Error('EACCES');
			},
			listNotes: () => [],
		};
		expect(buildInstructions(broken)).toMatch(/Nothing has been learned/);
	});

	it('formats workflow lines with params and app', () => {
		expect(workflowLine(workflow('chrome.open_url', {app: 'Google Chrome', params: {url: 'x'}}))).toBe('- chrome.open_url(url) [Google Chrome]: does chrome.open_url');
	});
});
