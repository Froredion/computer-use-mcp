import {existsSync, mkdirSync, statfsSync} from 'node:fs';
import {appendFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {looksLikeCredential, secretWords} from './learning.js';

/*
 * Trace recording, for training a small action policy (docs/action-policy-plan.md, phase 1).
 *
 * Opt-in: nothing is recorded unless COMPUTER_USE_MCP_TRACE_DIR names a folder that already exists
 * (it isn't created, so a trace folder on an unplugged drive just turns recording off). Each server
 * process writes one session folder:
 *   <dir>/<started>-<pid>/steps.jsonl   one JSON record per line (see TraceRecord)
 *   <dir>/<started>-<pid>/obs/<n>.jpg   the screen just before acting step n
 *   <dir>/<started>-<pid>/obs/<n>.json  the accessibility tree at that moment, and the screen geometry
 *
 * Only acting steps get an observation (clicks, typing, keys, scrolls, drags); checks and script
 * outcomes are recorded without one, so which actions worked can be worked out offline. Text that
 * looks like a credential, or is typed into a field named like one, is replaced by {{secret}}.
 * Recording never fails the action: errors turn it off and are logged once.
 */

/** Actions worth an observation: the ones a policy would have to choose. */
export const actingActions = new Set([
	'left_click',
	'right_click',
	'middle_click',
	'double_click',
	'triple_click',
	'click_text',
	'type',
	'paste',
	'key',
	'scroll',
	'left_click_drag',
	'right_click_drag',
	'middle_click_drag',
]);

/** Single calls recorded without an observation, as evidence of what worked. */
export const checkActions = new Set(['wait_for', 'assert', 'find', 'focus_app', 'open']);

/** Stop recording when the trace folder's disk has less free space than this. */
export const minFreeBytes = 2 * (1024 ** 3);
const freeCheckEvery = 50;

export type Observation = {jpeg: Buffer; tree?: unknown; geometry: Record<string, unknown>};

export type TraceRecord = {
	n: number;
	t: string;
	kind: 'act' | 'check' | 'script';
	/** Where it came from: a single tool call, or a step inside run_script (script id). */
	/** subgoal: the run_subgoal step this action carried out, which labels it for training. */
	source: 'call' | {script: number; subgoal?: string; k?: number};
	step?: Record<string, unknown>;
	ok?: boolean;
	error?: string;
	ms?: number;
	/** Observation file prefix (obs/<n>) when one was saved. */
	obs?: string;
	result?: unknown;
};

/** Turns credential-looking text into {{secret}}, the same way recent scripts are redacted. */
export class Redactor {
	private credentialField = false;

	redact(step: Record<string, unknown>): Record<string, unknown> {
		const {action, text} = step as {action?: string; text?: unknown};
		if (action === 'type' || action === 'paste' || action === 'clipboard_set') {
			const wasField = this.credentialField;
			this.credentialField = false;
			if (typeof text === 'string' && (wasField || looksLikeCredential(text))) {
				return {...step, text: '{{secret}}'};
			}

			return step;
		}

		if (action !== 'key' && action !== 'wait') {
			this.credentialField = secretWords.test(JSON.stringify(step));
		}

		return step;
	}
}

/** The step's fields worth keeping: drops overlay-only fields and huge payloads. */
function trimStep(step: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(step)) {
		if (['show', 'real_mouse_glide', 'note', 'pace_ms', 'hold_ms', 'goal', 'script', 'sequence', 'tracks'].includes(k)) {
			continue;
		}

		out[k] = v;
	}

	return out;
}

export class TraceRecorder {
	private readonly redactor = new Redactor();
	private session: string | undefined;
	private n = 0;
	private scripts = 0;
	private observations = 0;
	private disabled: string | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(
		private readonly dir: string | undefined,
		private readonly observe: () => Promise<Observation>,
		private readonly log: (message: string) => void = (m) => {
			console.error(`computer-use-mcp trace: ${m}`);
		},
		private readonly freeBytes: (dir: string) => number = (d) => {
			const s = statfsSync(d);
			return s.bavail * s.bsize;
		},
	) {
		if (dir && !existsSync(dir)) {
			this.disabled = `${dir} doesn't exist; not recording`;
			this.log(this.disabled);
		}
	}

	get enabled(): boolean {
		return Boolean(this.dir) && !this.disabled;
	}

	/** Wait for pending writes (tests, shutdown). */
	async flush(): Promise<void> {
		await this.queue;
	}

	/** A new id for a run_script, to group its steps. */
	startScript(): number {
		this.scripts += 1;
		return this.scripts;
	}

	/**
	 * Run an action, recording it: acting steps get an observation first. `source` says whether it's a
	 * single call or a step of run_script. The action's own errors pass through unchanged.
	 */
	async around<T>(step: Record<string, unknown>, source: TraceRecord['source'], run: () => Promise<T>, summarize: (r: T) => unknown = () => undefined): Promise<T> {
		if (!this.enabled) {
			return run();
		}

		// Every step goes through the redactor, so a find naming a password field marks the typing after it
		const redacted = this.redactor.redact(step);
		const action = String(step.action);
		const acting = actingActions.has(action);
		if (!acting && !(source === 'call' && checkActions.has(action))) {
			return run();
		}

		const n = this.next();
		const kept = trimStep(redacted);
		let obs: string | undefined;
		if (acting) {
			obs = await this.saveObservation(n);
		}

		const t0 = performance.now();
		const base = {
			n, t: new Date().toISOString(), kind: acting ? 'act' : 'check', source, step: kept, ...(obs ? {obs} : {}),
		} as const;
		try {
			const result = await run();
			this.write({
				...base, ok: true, ms: Math.round(performance.now() - t0), result: safeSummary(summarize, result),
			});
			return result;
		} catch (error) {
			this.write({
				...base, ok: false, ms: Math.round(performance.now() - t0), error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
			});
			throw error;
		}
	}

	/** After run_script: its outcome, which says whether the steps recorded under `script` worked. */
	scriptEnded(script: number, outcome: {ok: boolean; workflow?: string | undefined; steps: number; failed_at?: string | undefined; error?: string | undefined; ends_with_check: boolean; elapsed_ms: number; subgoals_verified?: (boolean | null)[]}): void {
		if (!this.enabled) {
			return;
		}

		this.write({
			n: this.next(), t: new Date().toISOString(), kind: 'script', source: {script}, ok: outcome.ok, ms: outcome.elapsed_ms, result: outcome,
		});
	}

	private next(): number {
		this.n += 1;
		return this.n;
	}

	private sessionDir(): string {
		if (!this.session) {
			const started = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
			this.session = join(this.dir!, `${started}-${process.pid}`);
			mkdirSync(join(this.session, 'obs'), {recursive: true});
		}

		return this.session;
	}

	private disable(reason: string): void {
		if (!this.disabled) {
			this.disabled = reason;
			this.log(`${reason}; recording stopped`);
		}
	}

	private async saveObservation(n: number): Promise<string | undefined> {
		try {
			if (this.observations % freeCheckEvery === 0 && this.freeBytes(this.dir!) < minFreeBytes) {
				this.disable(`less than ${minFreeBytes / (1024 ** 3)} GB free on the trace folder's disk`);
				return undefined;
			}

			this.observations += 1;
			const o = await this.observe();
			const dir = this.sessionDir();
			const name = `obs/${String(n).padStart(6, '0')}`;
			this.enqueue(async () => {
				await writeFile(join(dir, `${name}.jpg`), o.jpeg);
				await writeFile(join(dir, `${name}.json`), JSON.stringify({geometry: o.geometry, tree: o.tree}));
			});
			return name;
		} catch (error) {
			// A failed capture loses this observation only; the step is still recorded without one
			this.log(`observation failed: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	}

	private write(record: TraceRecord): void {
		try {
			const dir = this.sessionDir();
			this.enqueue(async () => appendFile(join(dir, 'steps.jsonl'), `${JSON.stringify(record)}\n`));
		} catch (error) {
			this.disable(`can't write to ${this.dir}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private enqueue(task: () => Promise<void>): void {
		this.queue = this.queue.then(task).catch((error: unknown) => {
			this.disable(`write failed: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
}

function safeSummary<T>(summarize: (r: T) => unknown, result: T): unknown {
	try {
		return summarize(result);
	} catch {
		return undefined;
	}
}
