import {spawn, execFileSync, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {overlay} from './overlay.js';

/*
 * Client for dist/bin/perception-helper (helper/perception-helper.swift), a long-lived process that
 * answers JSON-line requests over stdin/stdout. Spawning it per call would add ~30-50 ms and lose
 * its warm Vision model and cached AX elements, so one process is kept and restarted if it dies.
 */

const helperPath = fileURLToPath(new URL('../bin/perception-helper', import.meta.url));

type Pending = {resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout};

let proc: ChildProcessWithoutNullStreams | undefined;
let nextId = 0;
const pending = new Map<number, Pending>();

export class HelperError extends Error {
	constructor(message: string, readonly code: string) {
		super(message);
	}
}

/** Throws unless the perception actions can run on this platform. */
export function assertPerceptionSupported(): void {
	if (process.platform !== 'darwin') {
		throw new Error(`ui_tree, find, click_text, wait_for and pixel are not supported on this platform (${process.platform}); they need macOS. Use get_screenshot instead.`);
	}

	if (!existsSync(helperPath)) {
		throw new Error(`The perception helper isn't built (${helperPath} is missing). Install Xcode Command Line Tools (xcode-select --install) and run npm run build.`);
	}
}

let responsibleApp: string | undefined;

/**
 * The app macOS checks privacy permissions against: the nearest ancestor process that lives inside
 * an .app bundle (e.g. Terminal, Claude, Visual Studio Code), else "node".
 */
export function permissionAppName(): string {
	if (responsibleApp) {
		return responsibleApp;
	}

	responsibleApp = 'node';
	try {
		let {pid} = process;
		for (let hops = 0; hops < 30 && pid > 1; hops++) {
			const line = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {encoding: 'utf8'}).trim();
			const match = /^(\d+)\s+(.*)$/.exec(line);
			if (!match) {
				break;
			}

			const app = /\/([^/]+)\.app\/Contents\//.exec(match[2]!);
			if (app) {
				responsibleApp = app[1]!;
				break;
			}

			pid = Number(match[1]);
		}
	} catch {
		/* keep "node" */
	}

	return responsibleApp;
}

function failAll(error: Error): void {
	for (const [id, p] of pending) {
		clearTimeout(p.timer);
		pending.delete(id);
		p.reject(error);
	}
}

function start(): ChildProcessWithoutNullStreams {
	const child = spawn(helperPath, [], {stdio: ['pipe', 'pipe', 'pipe']});
	let buffer = '';
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (chunk: string) => {
		buffer += chunk;
		for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
			const line = buffer.slice(0, nl);
			buffer = buffer.slice(nl + 1);
			let msg: {id: number; result?: Record<string, unknown>; error?: string; code?: string};
			try {
				msg = JSON.parse(line) as typeof msg;
			} catch {
				continue;
			}

			const p = pending.get(msg.id);
			if (!p) {
				continue;
			}

			pending.delete(msg.id);
			clearTimeout(p.timer);
			if (msg.error !== undefined) {
				p.reject(new HelperError(msg.error, msg.code ?? 'failed'));
			} else {
				p.resolve(msg.result ?? {});
			}
		}
	});
	child.stderr.resume();
	const onGone = (why: string) => {
		if (proc === child) {
			proc = undefined;
		}

		failAll(new Error(`perception helper ${why}`));
	};

	child.on('exit', (code, signal) => {
		onGone(`exited (${signal ?? code})`);
	});
	child.on('error', (err) => {
		onGone(`failed: ${err.message}`);
	});
	// Don't keep the server alive just for the helper
	child.unref();
	(child.stdin as unknown as {unref?: () => void}).unref?.();
	(child.stdout as unknown as {unref?: () => void}).unref?.();
	(child.stderr as unknown as {unref?: () => void}).unref?.();
	return child;
}

/** Turn helper permission errors into one that names the app to allow. */
export function explain(error: unknown): Error {
	if (error instanceof HelperError) {
		const app = permissionAppName();
		if (error.code === 'no_accessibility') {
			return new Error(`Accessibility permission is missing. Allow "${app}" in System Settings > Privacy & Security > Accessibility, then restart it.`);
		}

		if (error.code === 'no_screen_capture') {
			return new Error(`Screen Recording permission is missing (needed for on-screen text and pixels). Allow "${app}" in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it.`);
		}
	}

	return error instanceof Error ? error : new Error(String(error));
}

const captureCommands = new Set(['ocr', 'ocrfind', 'thumb', 'pixel']);

/**
 * Send one request to the helper. `timeoutMs` covers the first OCR call too, which can take much
 * longer while macOS loads the text-recognition model; on timeout the helper is restarted.
 */
export async function helperCall<T = Record<string, unknown>>(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
	assertPerceptionSupported();
	proc ??= start();
	const child = proc;
	nextId += 1;
	const id = nextId;
	try {
		return await new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				child.kill();
				reject(new Error(`perception helper timed out after ${timeoutMs} ms on ${cmd}; it will be restarted`));
			}, timeoutMs);
			pending.set(id, {resolve: resolve as (v: Record<string, unknown>) => void, reject, timer});
			// Screen captures leave the overlay's window out, so it's never read as screen content
			const exclude = captureCommands.has(cmd) ? overlay.pid : undefined;
			child.stdin.write(`${JSON.stringify({
				id, cmd, ...args, ...(exclude ? {exclude} : {}),
			})}\n`);
		});
	} catch (error) {
		throw explain(error);
	}
}
