import {
	mkdtempSync, readdirSync, readFileSync, rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
	afterEach, beforeEach, describe, expect, it,
} from 'vitest';
import {
	minFreeBytes, Redactor, TraceRecorder, type Observation, type TraceRecord,
} from './trace.js';

let dir: string;
let observed: number;
let logs: string[];
const observe = async (): Promise<Observation> => {
	observed += 1;
	return {jpeg: Buffer.from('jpeg'), tree: {nodes: [{i: 0, role: 'AXButton', title: 'OK'}]}, geometry: {scale: 1}};
};

const plenty = () => minFreeBytes * 10;
const recorder = (free = plenty) => new TraceRecorder(dir, observe, (m) => logs.push(m), free);

function session(): {path: string; records: TraceRecord[]} {
	const [name] = readdirSync(dir);
	const path = join(dir, name!);
	const records = readFileSync(join(path, 'steps.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as TraceRecord);
	return {path, records};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'cu-trace-'));
	observed = 0;
	logs = [];
});
afterEach(() => {
	rmSync(dir, {recursive: true, force: true});
});

describe('TraceRecorder', () => {
	it('is off without a folder, and off (with one message) when the folder is missing', async () => {
		const off = new TraceRecorder(undefined, observe, (m) => logs.push(m));
		expect(await off.around({action: 'left_click'}, 'call', async () => 1)).toBe(1);
		expect(off.enabled).toBe(false);

		const missing = new TraceRecorder(join(dir, 'nope'), observe, (m) => logs.push(m));
		expect(missing.enabled).toBe(false);
		expect(logs).toHaveLength(1);
		expect(readdirSync(dir)).toEqual([]);
		expect(observed).toBe(0);
	});

	it('observes before an acting step and records its outcome', async () => {
		const t = recorder();
		const order: string[] = [];
		await t.around({action: 'left_click', coordinate: [10, 20], show: true}, 'call', async () => {
			order.push(`acted after ${observed} observation`);
			return {structuredContent: {x: 1}};
		}, (r) => r.structuredContent);
		await t.flush();

		expect(order).toEqual(['acted after 1 observation']);
		const {path, records} = session();
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({
			n: 1, kind: 'act', source: 'call', ok: true, obs: 'obs/000001', step: {action: 'left_click', coordinate: [10, 20]}, result: {x: 1},
		});
		expect(records[0]!.step).not.toHaveProperty('show');
		expect(readFileSync(join(path, 'obs/000001.jpg'), 'utf8')).toBe('jpeg');
		expect(JSON.parse(readFileSync(join(path, 'obs/000001.json'), 'utf8'))).toMatchObject({geometry: {scale: 1}});
	});

	it('records a failure and rethrows the action\'s error', async () => {
		const t = recorder();
		await expect(t.around({action: 'click_text', text: 'Nope'}, 'call', async () => {
			throw new Error('no match for "Nope"');
		})).rejects.toThrow('no match');
		await t.flush();
		expect(session().records[0]).toMatchObject({ok: false, error: 'no match for "Nope"'});
	});

	it('records single-call checks without an observation, and skips reads', async () => {
		const t = recorder();
		await t.around({action: 'wait_for', text: 'Saved'}, 'call', async () => 1);
		await t.around({action: 'ui_tree'}, 'call', async () => 1);
		await t.around({action: 'get_screenshot'}, 'call', async () => 1);
		await t.flush();
		const {records} = session();
		expect(records.map((r) => [r.kind, r.step?.action, r.obs])).toEqual([['check', 'wait_for', undefined]]);
		expect(observed).toBe(0);
	});

	it('groups script steps and records the script\'s outcome', async () => {
		const t = recorder();
		const id = t.startScript();
		await t.around({action: 'key', text: 'cmd+l'}, {script: id}, async () => undefined);
		await t.around({action: 'wait_for', text: 'Done'}, {script: id}, async () => undefined);
		t.scriptEnded(id, {
			ok: true, steps: 2, ends_with_check: true, elapsed_ms: 40,
		});
		await t.flush();
		const {records} = session();
		expect(records.map((r) => [r.kind, r.source])).toEqual([['act', {script: 1}], ['script', {script: 1}]]);
		expect(records[1]).toMatchObject({ok: true, result: {ends_with_check: true}});
	});

	it('stops when the disk is nearly full', async () => {
		const t = recorder(() => minFreeBytes - 1);
		await t.around({action: 'left_click'}, 'call', async () => undefined);
		await t.around({action: 'left_click'}, 'call', async () => undefined);
		await t.flush();
		expect(observed).toBe(0);
		expect(t.enabled).toBe(false);
		expect(logs.join()).toMatch(/GB free/);
	});

	it('keeps going without an observation when the capture fails', async () => {
		const t = new TraceRecorder(dir, async () => {
			throw new Error('no screen');
		}, (m) => logs.push(m), plenty);
		expect(await t.around({action: 'left_click'}, 'call', async () => 7)).toBe(7);
		await t.flush();
		expect(session().records[0]).toMatchObject({ok: true});
		expect(session().records[0]).not.toHaveProperty('obs');
		expect(t.enabled).toBe(true);
	});
});

describe('Redactor', () => {
	it('hides credential-looking text and text typed into a password field', () => {
		const r = new Redactor();
		expect(r.redact({action: 'type', text: 'hello world'})).toEqual({action: 'type', text: 'hello world'});
		expect(r.redact({action: 'type', text: 'Xk9#mP2q'})).toEqual({action: 'type', text: '{{secret}}'});
		r.redact({action: 'click_text', text: 'Password'});
		r.redact({action: 'key', text: 'tab'});
		expect(r.redact({action: 'type', text: 'plainword'})).toEqual({action: 'type', text: '{{secret}}'});
		expect(r.redact({action: 'type', text: 'plainword'})).toEqual({action: 'type', text: 'plainword'});
	});

	it('redacts through the recorder, including after an unrecorded find in a script', async () => {
		const t = recorder();
		const id = t.startScript();
		await t.around({action: 'find', text: 'Password', role: 'textfield'}, {script: id}, async () => undefined);
		await t.around({action: 'type', text: 'hunter2hunter'}, {script: id}, async () => undefined);
		await t.flush();
		const {records} = session();
		expect(records).toHaveLength(1);
		expect(records[0]!.step).toEqual({action: 'type', text: '{{secret}}'});
		expect(readFileSync(join(session().path, 'steps.jsonl'), 'utf8')).not.toContain('hunter2');
	});
});
