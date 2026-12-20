import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {Key} from '@nut-tree-fork/nut-js';
import {winKeyCode, type WinKey} from './winKeyCodes.js';
import type {CompiledSequence, SequenceResult} from './sequence.js';

/*
 * Windows player for run_sequence, drags and relative moves: dist/bin/input-helper.exe
 * (helper/input-helper-win.cs), a long-lived process that plays a whole time-sorted event list with
 * SendInput. Keys go by scan code and every move carries a real relative delta, so games and 3D
 * viewports that read raw input respond (nut-js warps the cursor, which turns no camera). Timing is
 * kept by the player, not by Node, at about a millisecond.
 */

const playerPath = fileURLToPath(new URL('../bin/input-helper.exe', import.meta.url));

/** Whether the native player is used here. COMPUTER_USE_MCP_NO_NATIVE_INPUT=1 forces nut-js (e.g. to compare). */
export function winNativeInput(): boolean {
	return process.platform === 'win32' && !process.env.COMPUTER_USE_MCP_NO_NATIVE_INPUT && existsSync(playerPath);
}

export type WinEvent =
	| [number, 'k', number, number, boolean, boolean]
	| [number, 'c', string, boolean]
	| [number, 'b', string, boolean, number]
	| [number, 'm', number, number, number, number]
	| [number, 'r', number, number]
	| [number, 's', number, number];

/** Encode for the player. Throws, before anything is sent, on keys Windows has no code for. */
export function encodeForWindows(compiled: CompiledSequence): {events: WinEvent[]; keys: WinKey[]; buttons: string[]} {
	const keys = new Map<string, WinKey>();
	const buttons = new Set<string>();
	const events = compiled.events.map(({t, op}): WinEvent => {
		switch (op.kind) {
			case 'key': {
				const code = winKeyCode(op.key);
				if (!code) {
					throw new Error(`run_sequence can't send ${Key[op.key]} on Windows`);
				}

				keys.set(code.join(), code);
				return [t, 'k', code[0], code[1], code[2], op.down];
			}

			case 'char':
				return [t, 'c', op.char, op.down];
			case 'button':
				buttons.add(op.button);
				return [t, 'b', op.button, op.down, op.clicks];
			case 'move':
				return [t, 'm', op.seg, op.x, op.y, op.e];
			case 'rel':
				return [t, 'r', op.dx, op.dy];
			case 'scroll':
				return [t, 's', op.dx, op.dy];
		}

		throw new Error('unreachable');
	});
	return {events, keys: [...keys.values()], buttons: [...buttons]};
}

type Pending = {resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout};

let proc: ChildProcessWithoutNullStreams | undefined;
let nextId = 0;
const pending = new Map<number, Pending>();

function start(): ChildProcessWithoutNullStreams {
	const child = spawn(playerPath, [], {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
	let buffer = '';
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (chunk: string) => {
		buffer += chunk;
		for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			let msg: {id: number; result?: unknown; error?: string};
			try {
				msg = JSON.parse(line) as typeof msg;
			} catch {
				continue;
			}

			const p = pending.get(msg.id);
			if (p) {
				pending.delete(msg.id);
				clearTimeout(p.timer);
				if (msg.error === undefined) {
					p.resolve(msg.result);
				} else {
					p.reject(new Error(`input player: ${msg.error}`));
				}
			}
		}
	});
	child.stderr.resume();
	const onGone = (why: string) => {
		if (proc === child) {
			proc = undefined;
		}

		for (const [id, p] of pending) {
			clearTimeout(p.timer);
			pending.delete(id);
			p.reject(new Error(`input player ${why}`));
		}
	};

	child.on('exit', (code, signal) => {
		onGone(`exited (${signal ?? code})`);
	});
	child.on('error', (error) => {
		onGone(`failed: ${error.message}`);
	});
	child.unref();
	(child.stdin as unknown as {unref?: () => void}).unref?.();
	(child.stdout as unknown as {unref?: () => void}).unref?.();
	(child.stderr as unknown as {unref?: () => void}).unref?.();
	return child;
}

async function call<T>(cmd: string, args: Record<string, unknown>, timeoutMs: number): Promise<T> {
	proc ??= start();
	const child = proc;
	nextId += 1;
	const id = nextId;
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			pending.delete(id);
			child.kill();
			reject(new Error(`input player timed out after ${timeoutMs} ms`));
		}, timeoutMs);
		pending.set(id, {resolve: resolve as (v: unknown) => void, reject, timer});
		child.stdin.write(`${JSON.stringify({id, cmd, ...args})}\n`);
	});
}

type PlayResult = {actual: number; sent: number; maxDrift: number; avgDrift: number; released: (number | string)[]; locked: boolean};

/**
 * Play encoded events. The player releases what it holds when it finishes or throws; if it dies or
 * times out, a fresh one releases any of `keys` and `buttons` Windows still reports as down.
 */
export async function playWinEvents(events: WinEvent[], endMs: number, keys: WinKey[] = [], buttons: string[] = [], keep = false): Promise<PlayResult> {
	try {
		return await call<PlayResult>('play', {events, end: endMs, ...(keep ? {keep: true} : {})}, endMs + 15_000);
	} catch (error) {
		await call('release', {keys, buttons}, 5000).catch(() => undefined);
		throw error;
	}
}

const keyName = (vk: number) => {
	const key = Object.values(Key).find((k) => typeof k === 'number' && winKeyCode(k)?.[0] === vk);
	return typeof key === 'number' ? Key[key] : `key 0x${vk.toString(16)}`;
};

/** Play a compiled sequence on Windows. */
export async function playOnWindows(compiled: CompiledSequence): Promise<SequenceResult & {cursor_captured?: true}> {
	const {events, keys, buttons} = encodeForWindows(compiled);
	const r = await playWinEvents(events, compiled.durationMs, keys, buttons);
	const round1 = (n: number) => Math.round(n * 10) / 10;
	return {
		ok: true,
		planned_ms: compiled.durationMs,
		actual_ms: round1(r.actual),
		events_sent: r.sent,
		max_drift_ms: round1(r.maxDrift),
		avg_drift_ms: round1(r.avgDrift),
		released_at_end: r.released.map((x) => (typeof x === 'number' ? keyName(x) : `${x} button`)),
		...(r.locked ? {cursor_captured: true as const} : {}),
	};
}
