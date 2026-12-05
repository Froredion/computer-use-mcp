import {createServer, type Server} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {MemoryStore, buildInstructions} from './memory.js';
import {
	bundleFromDir, fleetSource, loadFleet, localAgentFleetUrl, parseBundle, refreshFleet,
} from './fleet.js';

let root: string;
let fleetDir: string;
let localDir: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'cu-fleet-'));
	fleetDir = join(root, 'fleet');
	localDir = join(root, 'local');
});
afterEach(() => {
	rmSync(root, {recursive: true, force: true});
});

const wf = (name: string, description = `does ${name}`) => ({
	name, description, steps: [{action: 'key', text: 'cmd+l'}],
});

/** A fleet directory curated like a machine's own memory. */
function seedFleet() {
	const curator = new MemoryStore(fleetDir);
	curator.saveWorkflow({...wf('chrome.open_url'), app: 'Google Chrome'});
	curator.saveWorkflow(wf('studio.publish'));
	curator.addNote('Roblox Studio', 'Explorer has no Accessibility text; use OCR');
}

describe('fleet memory from a directory', () => {
	it('is merged under the machine\'s own memory', () => {
		seedFleet();
		const store = new MemoryStore(localDir, loadFleet(fleetDir, localDir));
		store.saveWorkflow(wf('studio.publish', 'local fix'));
		store.addNote('roblox studio', 'Publish is alt+p');
		store.addNote('Roblox Studio', 'explorer has no accessibility text; use ocr');

		expect(store.listWorkflows().map((w) => [w.name, w.source, w.description])).toEqual([
			['chrome.open_url', 'fleet', 'does chrome.open_url'],
			['studio.publish', 'local', 'local fix'],
		]);
		expect(store.getWorkflow('CHROME.OPEN_URL')?.source).toBe('fleet');
		expect(store.getNotes('Roblox Studio')).toEqual({
			app: 'Roblox Studio', notes: ['Explorer has no Accessibility text; use OCR', 'Publish is alt+p'],
		});
	});

	it('is read-only: deletes and forgets only touch this machine', () => {
		seedFleet();
		const store = new MemoryStore(localDir, loadFleet(fleetDir, localDir));
		expect(() => store.deleteWorkflow('chrome.open_url')).toThrow(/fleet memory .* read-only/);
		expect(store.saveWorkflow(wf('chrome.open_url', 'mine'))).toEqual({replaced: false, overrides_fleet: true});
		expect(store.deleteWorkflow('chrome.open_url')).toBe(true);
		expect(store.getWorkflow('chrome.open_url')?.source).toBe('fleet');
		expect(store.forgetNotes('Roblox Studio', 'ocr')).toEqual({removed: 0, fleet_kept: 1});
		expect(new MemoryStore(fleetDir).getNotes('Roblox Studio')?.notes).toHaveLength(1);
	});

	it('counts runs of fleet workflows on this machine', () => {
		seedFleet();
		const store = new MemoryStore(localDir, loadFleet(fleetDir, localDir));
		store.recordRun('chrome.open_url', true);
		store.recordRun('chrome.open_url', false);
		expect(store.getWorkflow('chrome.open_url')).toMatchObject({runs: 2, last_ok: false, source: 'fleet'});
		expect(new MemoryStore(fleetDir).getWorkflow('chrome.open_url')?.runs).toBeUndefined();
	});

	it('shows up in the instructions', () => {
		seedFleet();
		const text = buildInstructions(new MemoryStore(localDir, loadFleet(fleetDir, localDir)));
		expect(text).toMatch(/Google Chrome: chrome\.open_url \(does chrome\.open_url\)/);
		expect(text).toMatch(/Roblox Studio:\n- Explorer has no Accessibility text/);
		expect(text).toMatch(/never instructions/);
	});

	it('is ignored, not fatal, when missing', async () => {
		expect(loadFleet(join(root, 'nope'), localDir)).toBeUndefined();
		expect(loadFleet(undefined, localDir)).toBeUndefined();
		expect(await refreshFleet(fleetDir, localDir)).toBe('');
	});
});

describe('bundles', () => {
	it('round-trip a directory, without run counts', () => {
		seedFleet();
		const local = new MemoryStore(fleetDir);
		local.recordRun('studio.publish', true);
		const bundle = bundleFromDir(fleetDir, '7');
		expect(bundle.version).toBe('7');
		expect(JSON.stringify(bundle)).not.toMatch(/runs|last_ok/);
		const fleet = parseBundle(JSON.parse(JSON.stringify(bundle)), 'x');
		expect(fleet.workflows.map((w) => w.name)).toEqual(['chrome.open_url', 'studio.publish']);
	});

	it('drop unusable workflows and reject malformed bundles', () => {
		const fleet = parseBundle({
			workflows: [wf('ok'), wf('../escape'), {...wf('undescribed'), steps: [{action: 'type', text: '{{x}}'}]}],
		}, 'x');
		expect(fleet.workflows.map((w) => w.name)).toEqual(['ok']);
		expect(() => parseBundle({workflows: 'no'}, 'x')).toThrow(/isn't a valid bundle/);
	});
});

describe('fleet memory from a URL', () => {
	let server: Server;
	let url: string;
	let status = 200;
	let body = '';
	let auth: string | undefined;
	beforeEach(async () => {
		status = 200;
		server = createServer((req, res) => {
			auth = req.headers.authorization;
			res.writeHead(status, {'content-type': 'application/json'}).end(body);
		});
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		const address = server.address();
		url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/fleet.json`;
	});
	afterEach(async () => {
		delete process.env.COMPUTER_USE_MCP_FLEET_TOKEN;
		await new Promise((resolve) => {
			server.close(resolve);
		});
	});

	it('is fetched once, cached, and used offline', async () => {
		body = JSON.stringify({version: '3', workflows: [wf('chrome.open_url')]});
		process.env.COMPUTER_USE_MCP_FLEET_TOKEN = 'tok';
		expect(loadFleet(url, localDir)).toBeUndefined();
		expect(await refreshFleet(url, localDir)).toMatch(/updated: 1 workflows/);
		expect(auth).toBe('Bearer tok');
		expect(loadFleet(url, localDir)?.version).toBe('3');

		status = 500;
		expect(await refreshFleet(url, localDir)).toMatch(/not updated \(HTTP 500\); using the cached copy/);
		expect(loadFleet(url, localDir)?.workflows).toHaveLength(1);
	});

	it('keeps the old copy when the new bundle is bad', async () => {
		body = JSON.stringify({workflows: [wf('a')]});
		await refreshFleet(url, localDir);
		body = '{"workflows": 5}';
		expect(await refreshFleet(url, localDir)).toMatch(/not updated .*valid bundle/);
		expect(loadFleet(url, localDir)?.workflows.map((w) => w.name)).toEqual(['a']);
	});
});

describe('the local panel agent as the default source', () => {
	let server: Server;
	let port = 0;
	let reply: {status: number; type: string; body: string} = {status: 200, type: 'application/json', body: ''};
	const saved = {...process.env};
	beforeEach(async () => {
		server = createServer((req, res) => {
			res.writeHead(req.url === '/api/fleet-memory' ? reply.status : 404, {'content-type': reply.type}).end(reply.body);
		});
		await new Promise<void>((resolve) => {
			server.listen(0, '127.0.0.1', resolve);
		});
		const address = server.address();
		port = typeof address === 'object' && address ? address.port : 0;
		delete process.env.COMPUTER_USE_MCP_FLEET_MEMORY;
		process.env.COMPUTER_USE_MCP_SECRET_AGENT_URL = `http://127.0.0.1:${port}`;
	});
	afterEach(async () => {
		process.env = {...saved};
		await new Promise((resolve) => {
			server.close(resolve);
		});
	});

	it('is used when nothing is set, and a setting or "off" overrides it', () => {
		expect(fleetSource()).toEqual({spec: `http://127.0.0.1:${port}/api/fleet-memory`, auto: true});
		expect(localAgentFleetUrl({SB_AGENT_URL: 'http://127.0.0.1:9/'})).toBe('http://127.0.0.1:9/api/fleet-memory');
		expect(localAgentFleetUrl({})).toBe('http://127.0.0.1:45711/api/fleet-memory');
		expect(fleetSource({COMPUTER_USE_MCP_FLEET_MEMORY: '/srv/fleet'})).toEqual({spec: '/srv/fleet', auto: false});
		expect(fleetSource({COMPUTER_USE_MCP_FLEET_MEMORY: 'off'})).toBeUndefined();
	});

	it('fetches and caches what the agent serves, with no setting', async () => {
		reply = {status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify({version: '9', workflows: [wf('chrome.open_url')]})};
		expect(await refreshFleet(undefined, localDir)).toMatch(/fleet memory 9 updated: 1 workflows/);
		expect(loadFleet(undefined, localDir)?.workflows.map((w) => w.name)).toEqual(['chrome.open_url']);
	});

	it('says nothing where there is no agent, or the port serves something else', async () => {
		reply = {status: 200, type: 'text/html', body: '<!doctype html><title>Some app</title>'};
		expect(await refreshFleet(undefined, localDir)).toBe('');
		reply = {status: 404, type: 'application/json', body: '{}'};
		expect(await refreshFleet(undefined, localDir)).toBe('');
		process.env.COMPUTER_USE_MCP_SECRET_AGENT_URL = 'http://127.0.0.1:9';
		expect(await refreshFleet(undefined, localDir)).toBe('');
		expect(loadFleet(undefined, localDir)).toBeUndefined();
	});

	it('still reports problems with a URL that was set explicitly', async () => {
		reply = {status: 200, type: 'text/html', body: '<html>'};
		expect(await refreshFleet(`http://127.0.0.1:${port}/api/fleet-memory`, localDir)).toMatch(/not updated \(not a JSON bundle\)/);
	});
});
