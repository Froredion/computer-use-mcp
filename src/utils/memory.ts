import {
	existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

/*
 * What the agent learns on this computer, kept between sessions:
 *
 * - Workflows: scripts that worked, saved under a name with {{param}} placeholders, so a job done
 *   once is replayed next time in one call instead of being planned again.
 * - Notes: short facts per app ("Roblox Studio: the Explorer panel has no Accessibility text, use OCR"),
 *   so the agent doesn't rediscover an app's quirks every session.
 *
 * Both are plain files a person can read and edit, under ~/.computer-use-mcp-memory (or
 * COMPUTER_USE_MCP_MEMORY_DIR). buildInstructions() turns them into the MCP server's instructions,
 * which clients put in the model's system prompt, so every session starts knowing them.
 */

export const maxNotesPerApp = 40;
export const maxNoteChars = 300;
export const maxWorkflows = 500;

export type Workflow = {
	name: string;
	description: string;
	app?: string | undefined;
	/** Placeholder name -> what to pass. Used in steps as "{{name}}" inside any string. */
	params?: Record<string, string> | undefined;
	steps: unknown[];
	saved_at: string;
	runs?: number | undefined;
	last_run_at?: string | undefined;
	last_ok?: boolean | undefined;
};

export function memoryDir(): string {
	return process.env.COMPUTER_USE_MCP_MEMORY_DIR || join(homedir(), '.computer-use-mcp-memory');
}

const namePattern = /^[a-z\d][\w.-]{0,63}$/i;

export function checkWorkflowName(name: string): void {
	if (!namePattern.test(name)) {
		throw new Error(`Workflow name "${name}" must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit (e.g. "chrome.open_url")`);
	}
}

/** A file-safe, case-insensitive key for an app name: "Roblox Studio" -> "roblox-studio". */
export function appSlug(app: string): string {
	const slug = app.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
		.replace(/\.(app|exe)$/, '')
		.replace(/[^a-z\d]+/g, '-')
		.replace(/^-+|-+$/g, '');
	if (!slug) {
		throw new Error(`"${app}" isn't a usable app name`);
	}

	return slug.slice(0, 64);
}

// --- Placeholders ---

const placeholder = /{{\s*([A-Za-z_]\w*)\s*}}/g;

/** Every {{name}} used anywhere in a value, in first-use order. */
export function usedParams(value: unknown): string[] {
	const found = new Set<string>();
	const visit = (v: unknown) => {
		if (typeof v === 'string') {
			for (const m of v.matchAll(placeholder)) {
				found.add(m[1]!);
			}
		} else if (Array.isArray(v)) {
			v.forEach(visit);
		} else if (v && typeof v === 'object') {
			Object.values(v).forEach(visit);
		}
	};

	visit(value);
	return [...found];
}

/** Replace {{name}} in every string of `steps` with `values[name]`. Throws on a missing or unknown parameter. */
export function fillParams(steps: unknown[], values: Record<string, string>, declared: Record<string, string> = {}): unknown[] {
	const unknown = Object.keys(values).filter((k) => !(k in declared));
	if (unknown.length > 0) {
		throw new Error(`Unknown parameter(s): ${unknown.join(', ')}. This workflow takes: ${Object.keys(declared).join(', ') || 'none'}`);
	}

	const missing = usedParams(steps).filter((k) => values[k] === undefined);
	if (missing.length > 0) {
		throw new Error(`Missing parameter(s): ${missing.map((k) => `${k} (${declared[k] ?? 'no description'})`).join(', ')}`);
	}

	const fill = (v: unknown): unknown => {
		if (typeof v === 'string') {
			return v.replace(placeholder, (_, k: string) => values[k]!);
		}

		if (Array.isArray(v)) {
			return v.map(fill);
		}

		if (v && typeof v === 'object') {
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
		}

		return v;
	};

	return steps.map(fill);
}

// --- Store ---

/** Write a file atomically, so a crash never leaves half a workflow behind. */
function writeAtomic(path: string, text: string): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text);
	renameSync(tmp, path);
}

function sub(dir: string, name: 'workflows' | 'notes', create = false): string {
	const path = join(dir, name);
	if (create) {
		mkdirSync(path, {recursive: true});
	}

	return path;
}

function notesPath(dir: string, app: string): string {
	return join(sub(dir, 'notes'), `${appSlug(app)}.md`);
}

export class MemoryStore {
	constructor(readonly dir: string = memoryDir()) {}

	// Workflows

	listWorkflows(): Workflow[] {
		const dir = sub(this.dir, 'workflows');
		if (!existsSync(dir)) {
			return [];
		}

		const out: Workflow[] = [];
		for (const file of readdirSync(dir)) {
			if (!file.endsWith('.json')) {
				continue;
			}

			try {
				const w = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Workflow;
				if (typeof w.name === 'string' && Array.isArray(w.steps)) {
					out.push(w);
				}
			} catch {
				// A hand-edited file that no longer parses is skipped, not fatal
			}
		}

		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	getWorkflow(name: string): Workflow | undefined {
		checkWorkflowName(name);
		const path = join(sub(this.dir, 'workflows'), `${name.toLowerCase()}.json`);
		if (!existsSync(path)) {
			return undefined;
		}

		return JSON.parse(readFileSync(path, 'utf8')) as Workflow;
	}

	/** Save (or replace) a workflow. Returns whether one by that name was replaced. */
	saveWorkflow(w: Omit<Workflow, 'saved_at'>): {replaced: boolean} {
		checkWorkflowName(w.name);
		const declared = w.params ?? {};
		const undeclared = usedParams(w.steps).filter((k) => !(k in declared));
		if (undeclared.length > 0) {
			throw new Error(`Steps use {{${undeclared.join('}}, {{')}}} but params doesn't describe ${undeclared.length > 1 ? 'them' : 'it'}`);
		}

		const previous = this.getWorkflow(w.name);
		if (!previous && this.listWorkflows().length >= maxWorkflows) {
			throw new Error(`There are already ${maxWorkflows} saved workflows; delete some first`);
		}

		const record: Workflow = {
			...w,
			saved_at: new Date().toISOString(),
			...(previous?.runs ? {runs: previous.runs, last_run_at: previous.last_run_at, last_ok: previous.last_ok} : {}),
		};
		writeAtomic(join(sub(this.dir, 'workflows', true), `${w.name.toLowerCase()}.json`), `${JSON.stringify(record, null, '\t')}\n`);
		return {replaced: previous !== undefined};
	}

	deleteWorkflow(name: string): boolean {
		checkWorkflowName(name);
		const path = join(sub(this.dir, 'workflows'), `${name.toLowerCase()}.json`);
		if (!existsSync(path)) {
			return false;
		}

		rmSync(path);
		return true;
	}

	/** Count a run, so the instructions can list the workflows that are used and still work first. */
	recordRun(name: string, ok: boolean): void {
		const w = this.getWorkflow(name);
		if (!w) {
			return;
		}

		w.runs = (w.runs ?? 0) + 1;
		w.last_run_at = new Date().toISOString();
		w.last_ok = ok;
		writeAtomic(join(sub(this.dir, 'workflows', true), `${name.toLowerCase()}.json`), `${JSON.stringify(w, null, '\t')}\n`);
	}

	// Notes: one Markdown file per app, a "# App Name" heading then one "- note" line each

	getNotes(app: string): {app: string; notes: string[]} | undefined {
		const path = notesPath(this.dir, app);
		return existsSync(path) ? parseNotes(readFileSync(path, 'utf8'), app) : undefined;
	}

	/** Every app's notes, most recently changed first. */
	listNotes(): {app: string; notes: string[]; changed: number}[] {
		const dir = sub(this.dir, 'notes');
		if (!existsSync(dir)) {
			return [];
		}

		return readdirSync(dir)
			.filter((f) => f.endsWith('.md'))
			.map((f) => {
				const path = join(dir, f);
				return {...parseNotes(readFileSync(path, 'utf8'), f.slice(0, -3)), changed: statSync(path).mtimeMs};
			})
			.filter((n) => n.notes.length > 0)
			.sort((a, b) => b.changed - a.changed);
	}

	/** Add a note for an app. Returns false if the same note is already there. */
	addNote(app: string, note: string): {added: boolean; count: number} {
		const text = note.replace(/\s+/g, ' ').trim();
		if (!text) {
			throw new Error('The note is empty');
		}

		if (text.length > maxNoteChars) {
			throw new Error(`Keep a note under ${maxNoteChars} characters (this one is ${text.length}); split it or say it shorter`);
		}

		const current = this.getNotes(app) ?? {app, notes: []};
		if (current.notes.some((n) => n.toLowerCase() === text.toLowerCase())) {
			return {added: false, count: current.notes.length};
		}

		if (current.notes.length >= maxNotesPerApp) {
			throw new Error(`${current.app} already has ${maxNotesPerApp} notes; remove outdated ones first (forget_note)`);
		}

		const notes = [...current.notes, text];
		sub(this.dir, 'notes', true);
		writeAtomic(notesPath(this.dir, app), formatNotes(current.app, notes));
		return {added: true, count: notes.length};
	}

	/** Remove the notes containing `match` (case-insensitive), or all of the app's notes without one. */
	forgetNotes(app: string, match?: string): number {
		const current = this.getNotes(app);
		if (!current) {
			return 0;
		}

		const needle = match?.toLowerCase().trim();
		const keep = needle ? current.notes.filter((n) => !n.toLowerCase().includes(needle)) : [];
		const removed = current.notes.length - keep.length;
		if (keep.length === 0) {
			rmSync(notesPath(this.dir, app));
		} else if (removed > 0) {
			writeAtomic(notesPath(this.dir, app), formatNotes(current.app, keep));
		}

		return removed;
	}
}

export function parseNotes(text: string, fallbackApp: string): {app: string; notes: string[]} {
	const heading = /^#\s+(.+)$/m.exec(text);
	const notes = text.split('\n')
		.map((l) => /^\s*[-*]\s+(.+)$/.exec(l)?.[1]?.trim())
		.filter((n): n is string => Boolean(n));
	return {app: heading?.[1]?.trim() ?? fallbackApp, notes};
}

export function formatNotes(app: string, notes: string[]): string {
	return `# ${app}\n\n${notes.map((n) => `- ${n}`).join('\n')}\n`;
}

// --- Instructions ---

export const maxLearnedChars = 8000;

const strategy = `How to work fast with the computer tool: most of the time goes on your own round trips (seconds each), not on the actions (milliseconds), so do a job in as few calls as you can.
1. Replay before you plan. If a saved workflow below fits the job, run it: {"action": "run_script", "workflow": "<name>", "params": {...}}. One call.
2. Look with text, not pictures. ui_tree, find, wait_for and pixel answer in milliseconds without an image. Take a screenshot only to see layout or images, or when they find nothing.
3. Do the job in one run_script. Once you know the steps, send them all at once. If it fails, it returns the failing step and the window's outline; fix the rest of the script and send it again.
4. Keep what you learn (the memory tool). After a job works that is likely to come up again, save it with save_workflow, with what changes between runs as {{params}}. When you find something about an app that cost you calls to work out (a menu path, a control only OCR can see, a dialog that always appears, a shortcut that works), add one short note for that app. Remove notes that turn out to be wrong. Don't save secrets or personal data in either.`;

/** One line describing a workflow for the instructions: name(params) [app] — description. */
export function workflowLine(w: Workflow): string {
	const params = Object.keys(w.params ?? {});
	const health = w.last_ok === false ? ' (failed last time; check it)' : '';
	return `- ${w.name}${params.length > 0 ? `(${params.join(', ')})` : ''}${w.app ? ` [${w.app}]` : ''}: ${w.description}${health}`;
}

/**
 * The server's instructions: how to use the tools quickly, then what was learned on this computer,
 * capped at maxLearnedChars. Workflows that are used and still work come first; apps with recently
 * changed notes come first; what doesn't fit is named so the model can read it with the memory tool.
 */
export function buildInstructions(store: Pick<MemoryStore, 'listWorkflows' | 'listNotes'>, budget = maxLearnedChars): string {
	let workflows: Workflow[] = [];
	let notes: {app: string; notes: string[]}[] = [];
	try {
		workflows = store.listWorkflows();
		notes = store.listNotes();
	} catch {
		// Unreadable memory must never stop the server from starting
	}

	const parts = [strategy];
	if (workflows.length === 0 && notes.length === 0) {
		parts.push('Nothing has been learned on this computer yet: no saved workflows or app notes.');
		return parts.join('\n\n');
	}

	let left = budget;
	const take = (line: string): boolean => {
		if (line.length + 1 > left) {
			return false;
		}

		left -= line.length + 1;
		return true;
	};

	const ranked = [...workflows].sort((a, b) => Number(b.last_ok !== false) - Number(a.last_ok !== false)
		|| (b.runs ?? 0) - (a.runs ?? 0)
		|| a.name.localeCompare(b.name));
	const wfLines: string[] = [];
	for (const w of ranked) {
		if (!take(workflowLine(w))) {
			break;
		}

		wfLines.push(workflowLine(w));
	}

	const noteBlocks: string[] = [];
	const skippedApps: string[] = [];
	for (const n of notes) {
		const block = [`${n.app}:`, ...n.notes.map((x) => `- ${x}`)].join('\n');
		if (take(block)) {
			noteBlocks.push(block);
		} else {
			skippedApps.push(n.app);
		}
	}

	if (wfLines.length > 0) {
		const more = workflows.length - wfLines.length;
		parts.push(`Saved workflows (run with run_script + workflow; read the steps with the memory tool's get_workflow):\n${wfLines.join('\n')}${more > 0 ? `\n… and ${more} more (memory tool: list)` : ''}`);
	}

	if (noteBlocks.length > 0 || skippedApps.length > 0) {
		parts.push(`Notes about apps on this computer:\n${noteBlocks.join('\n')}${skippedApps.length > 0 ? `\nAlso notes for: ${skippedApps.join(', ')} (memory tool: notes)` : ''}`);
	}

	return parts.join('\n\n');
}
