import {narrate, type NarratedStep} from './narration.js';
import {appMemoryText, type MemoryStore} from './memory.js';
import {redactCode} from './codeMemory.js';

/*
 * Learning without asking the model to remember to.
 *
 * The memory eval showed the model doesn't save on its own: told to keep routine jobs and app
 * quirks, in the instructions or in a tool result right after a job worked, it did the job and
 * answered, every time (it's trained to be wary of instructions inside tool results). So the
 * server records what it can observe itself:
 * - a script that worked (3+ steps) is kept as "recent.<hash>" with a description generated from its
 *   steps, and counted when the same job runs again; scripts that touch anything password-like aren't;
 * - a label only OCR could find is added to the app's automatic "found only by OCR" note;
 * - the first time a session touches an app, what's saved for it comes back with the result, so
 *   memory that didn't fit in the instructions still arrives when it's needed.
 */

/** Scripts shorter than this aren't worth keeping: replaying them saves no calls. */
export const minStepsToKeep = 3;

/** Words that mark a field or step as taking a credential. */
export const secretWords = /password|passcode|passphrase|passwd|\bpin\b|secret|token|api[ _-]?key|\b2fa\b|\botp\b|one[- ]time|verification code|credit card|card number|\bcvv\b/i;

/**
 * Typed text that looks like a credential: one "word" of 6-64 characters mixing at least three of
 * lower case, upper case, digits and symbols, or a 4-8 digit code, and not a URL, email address,
 * path or file name.
 */
export function looksLikeCredential(text: string): boolean {
	const t = text.replace(/[\n\t]+$/, '');
	if (/^\d{4,8}$/.test(t)) {
		return true;
	}

	if (t.length < 6 || t.length > 64 || /\s/.test(t) || /^[a-z][\w+.-]*:\/\/|^www\.|@[\w-]+\.|^[~/\\]|^[A-Za-z]:\\|\.[a-z]{2,4}$/i.test(t)) {
		return false;
	}

	const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^\w\s]/].filter((r) => r.test(t)).length;
	return kinds >= 3;
}

/**
 * A script made safe to keep: text typed into a credential field (one a step just before named with
 * a password-like word) or that looks like a credential becomes {{secret1}}, {{secret2}}, … everywhere
 * it appears, and is described as a param the caller must pass. The values themselves are never kept.
 */
export function redactSecrets(steps: unknown[]): {steps: unknown[]; params: Record<string, string>} {
	const secrets = findSecrets(steps);
	if (secrets.length === 0) {
		return {steps, params: {}};
	}

	const replace = Object.fromEntries(secrets.map((v, i) => [v, `secret${i + 1}`]));
	return {
		steps: parameterize(steps, replace),
		params: Object.fromEntries(secrets.map((_, i) => [`secret${i + 1}`, 'a password or code typed here (never stored; ask the user or use what they gave you)'])),
	};
}

/** The text a script typed, pasted or put on the clipboard that is a credential (see redactSecrets), in order. */
export function findSecrets(steps: unknown[]): string[] {
	const secrets: string[] = [];
	let credentialField = false;
	// Nested steps (if/repeat/try blocks) in document order
	const flat = (list: unknown[]): unknown[] => list.flatMap((s) => {
		const step = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>;
		return [s, ...['then', 'else', 'steps', 'catch'].flatMap((k) => (Array.isArray(step[k]) ? flat(step[k] as unknown[]) : []))];
	});
	for (const s of flat(steps)) {
		const step = (s && typeof s === 'object' ? s : {}) as {action?: string; text?: unknown};
		if ((step.action === 'type' || step.action === 'paste' || step.action === 'clipboard_set') && typeof step.text === 'string') {
			const value = step.text.replace(/[\n\t]+$/, '');
			if (value && (credentialField || looksLikeCredential(value)) && !secrets.includes(value)) {
				secrets.push(value);
			}

			credentialField = false;
		} else if (step.action !== 'key' && step.action !== 'wait') {
			// A click or find naming a credential field marks the next typing as one; keys like Tab keep it
			credentialField = secretWords.test(JSON.stringify(s));
		}
	}

	return secrets;
}

/** A plain description of what a script does, from its steps' captions: "Typing the address …; Waiting for “Open tickets” to appear". */
export function describeSteps(steps: unknown[], max = 220): string {
	const parts = steps
		.filter((s): s is NarratedStep => Boolean(s) && typeof s === 'object' && !['wait', 'key_down', 'key_up', 'get_cursor_position'].includes((s as {action?: string}).action ?? ''))
		.map((s) => {
			try {
				return narrate(s);
			} catch {
				return '';
			}
		})
		.filter(Boolean);
	const text = parts.join('; ');
	return text.length > max ? `${text.slice(0, max - 1)}…` : text || 'A script';
}

export type ScriptRecord = {action?: string; result?: unknown; skipped?: string};

/** The text of a match only OCR could find, from a find/click_text record or result. */
function ocrLabel(result: unknown): string | undefined {
	if (!result || typeof result !== 'object') {
		return undefined;
	}

	const r = result as Record<string, unknown>;
	const first = Array.isArray(r.matches) ? r.matches[0] as Record<string, unknown> | undefined : undefined;
	const match = (r.clicked as Record<string, unknown> | undefined) ?? first ?? r;
	return match?.source === 'ocr' && typeof match.text === 'string' ? match.text : undefined;
}

const appOfSteps = (steps: unknown[]) => steps.map((s) => (s as {app?: unknown})?.app).find((a): a is string => typeof a === 'string' && a !== '');

export class Learner {
	/** The steps of the last script that succeeded (not a replay), for save_workflow from "last". */
	lastScript: unknown[] | undefined;
	/** The code of the last code run that succeeded, when it came after lastScript. */
	lastCode: string | undefined;
	/** The app most recently read (ui_tree, find), for scripts that don't name one. */
	currentApp: string | undefined;
	private readonly shownApps = new Set<string>();

	constructor(readonly store?: MemoryStore) {}

	/** After run_script: keep a script that worked; record OCR-only labels. Returns fields for the result. */
	afterScript(steps: unknown[], result: {ok: boolean; steps?: ScriptRecord[]}, opts: {workflow?: string | undefined; app?: string | undefined} = {}): {kept_as?: string} {
		const app = opts.app ?? appOfSteps(steps) ?? this.currentApp;
		for (const record of result.steps ?? []) {
			const label = ocrLabel(record.result);
			if (label && app) {
				this.store?.addOcrLabel(app, label);
			}
		}

		// Only clean successes are worth replaying: a script whose optional step failed or timed out
		// would replay that failure (the real-screen bench caught one that sat out a 15 s timeout every time)
		const clean = !(result.steps ?? []).some((r) => (r as {skipped?: unknown}).skipped);
		if (!result.ok || opts.workflow || steps.length < minStepsToKeep || !clean) {
			if (result.ok && !opts.workflow && steps.length >= minStepsToKeep) {
				this.lastScript = steps;
				this.lastCode = undefined;
			}

			return {};
		}

		this.lastScript = steps;
		this.lastCode = undefined;
		if (!this.store) {
			return {};
		}

		try {
			const safe = redactSecrets(steps);
			return {kept_as: this.store.captureRecent(safe.steps, describeSteps(safe.steps), app, safe.params)};
		} catch {
			return {};
		}
	}

	/**
	 * After run_script with code: keep code that worked (it made 3+ actions, none skipped), like a
	 * script; record OCR-only labels. Text typed that looks like a credential becomes {{secretN}}
	 * in the code, and code whose credentials can't be taken out that way (it built or read them) isn't kept.
	 */
	afterCode(code: string, executed: unknown[], result: {ok: boolean; steps?: ScriptRecord[]}, opts: {workflow?: string | undefined; app?: string | undefined} = {}): {kept_as?: string} {
		const app = opts.app ?? appOfSteps(executed) ?? this.currentApp;
		for (const record of result.steps ?? []) {
			const label = ocrLabel(record.result);
			if (label && app) {
				this.store?.addOcrLabel(app, label);
			}
		}

		const clean = !(result.steps ?? []).some((r) => (r as {skipped?: unknown}).skipped);
		if (!result.ok || opts.workflow || executed.length < minStepsToKeep || !clean) {
			return {};
		}

		this.lastCode = code;
		this.lastScript = undefined;
		const safe = redactCode(code, findSecrets(executed));
		if (!this.store || !safe) {
			return {};
		}

		try {
			// Described from the actions with their secrets taken out too
			return {kept_as: this.store.captureRecent([], describeSteps(redactSecrets(executed).steps), app, safe.params, safe.code)};
		} catch {
			return {};
		}
	}

	/** After a single find or click_text: note the app being worked in, and an OCR-only label. */
	afterFind(result: unknown, app: string | undefined): void {
		const where = app ?? (result && typeof result === 'object' && typeof (result as {app?: unknown}).app === 'string' ? (result as {app: string}).app : undefined);
		if (where) {
			this.currentApp = where;
		}

		const label = ocrLabel(result);
		if (label && where) {
			this.store?.addOcrLabel(where, label);
		}
	}

	/** The first time this session touches `app`: what's saved for it, as text for the result. */
	firstUse(app: string | undefined): string | undefined {
		if (!app || !this.store) {
			return undefined;
		}

		this.currentApp = app;
		const key = app.toLowerCase();
		if (this.shownApps.has(key)) {
			return undefined;
		}

		this.shownApps.add(key);
		try {
			return appMemoryText(this.store, app);
		} catch {
			return undefined;
		}
	}
}

/**
 * The last script with literal values swapped for {{params}}: `replace` maps a literal (a URL, a name,
 * a password) to a param name, everywhere it appears in a string. Longer literals go first, so
 * "example.com/team/42" is replaced before "example.com".
 */
export function parameterize(steps: unknown[], replace: Record<string, string>): unknown[] {
	const pairs = Object.entries(replace).filter(([literal]) => literal !== '').sort(([a], [b]) => b.length - a.length);
	for (const [literal, param] of pairs) {
		if (!/^[A-Za-z_]\w*$/.test(param)) {
			throw new Error(`"${param}" isn't a usable param name: use letters, digits and _ (e.g. "url")`);
		}

		if (!JSON.stringify(steps).includes(JSON.stringify(literal).slice(1, -1))) {
			throw new Error(`"${literal}" doesn't appear in the last script, so it can't become {{${param}}}`);
		}
	}

	const swap = (v: unknown): unknown => {
		if (typeof v === 'string') {
			// One pass over the string, so a param's {{name}} is never matched by a later literal
			let out = '';
			for (let i = 0; i < v.length;) {
				const hit = pairs.find(([literal]) => v.startsWith(literal, i));
				if (hit) {
					out += `{{${hit[1]}}}`;
					i += hit[0].length;
				} else {
					out += v[i];
					i += 1;
				}
			}

			return out;
		}

		if (Array.isArray(v)) {
			return v.map(swap);
		}

		if (v && typeof v === 'object') {
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
		}

		return v;
	};

	return steps.map(swap);
}
