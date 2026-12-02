import {
	existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {
	checkWorkflowName, memoryDir, readAllNotes, readWorkflows, usedParams, type Fleet, type Workflow,
} from './memory.js';

/*
 * Fleet memory: workflows and notes shared by many machines with the same setup (a pool of VMs).
 *
 * COMPUTER_USE_MCP_FLEET_MEMORY names it, either:
 * - a directory laid out like a machine's own memory (workflows/*.json, notes/*.md), typically a
 *   git checkout that something else keeps pulled; read directly at the start of each session; or
 * - an http(s) URL serving a bundle (see bundleSchema, made by `computer-use-mcp memory-bundle DIR`),
 *   fetched when the server starts and cached in this machine's memory directory, so a session never
 *   waits on the network and an offline machine keeps using the last copy. COMPUTER_USE_MCP_FLEET_TOKEN,
 *   if set, is sent as a bearer token.
 *
 * It is read-only on the machines: what they learn goes to their own memory, and reaches the fleet
 * only when someone copies it there, so one machine's mistake (or a note planted by a web page)
 * can't spread to the others on its own.
 */

export const fleetEnv = 'COMPUTER_USE_MCP_FLEET_MEMORY';
export const maxBundleBytes = 2_000_000;

const workflowSchema = z.object({
	name: z.string(),
	description: z.string(),
	app: z.string().optional(),
	params: z.record(z.string(), z.string()).optional(),
	steps: z.array(z.unknown()).min(1),
	saved_at: z.string().optional(),
}).loose();

export const bundleSchema = z.object({
	version: z.string().optional(),
	workflows: z.array(workflowSchema).default([]),
	notes: z.array(z.object({app: z.string().min(1), notes: z.array(z.string())})).default([]),
});

export type Bundle = z.infer<typeof bundleSchema>;

const isUrl = (spec: string) => /^https?:\/\//i.test(spec);
const cachePath = (dir: string) => join(dir, 'fleet-cache.json');

/** Parse a bundle, dropping (not failing on) workflows with a bad name or undescribed placeholders. */
export function parseBundle(raw: unknown, source: string): Fleet {
	const parsed = bundleSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(`Fleet memory at ${source} isn't a valid bundle: ${parsed.error.issues[0]?.message ?? 'unknown problem'}`);
	}

	const workflows = parsed.data.workflows.filter((w) => {
		try {
			checkWorkflowName(w.name);
		} catch {
			return false;
		}

		return usedParams(w.steps).every((k) => k in (w.params ?? {}));
	}).map((w) => ({...w, saved_at: w.saved_at ?? ''})) as Workflow[];
	return {
		source, version: parsed.data.version, workflows, notes: parsed.data.notes,
	};
}

/** A machine-memory-shaped directory as a bundle, for serving the fleet memory over HTTP. */
export function bundleFromDir(dir: string, version?: string): Bundle {
	if (!existsSync(dir) || !statSync(dir).isDirectory()) {
		throw new Error(`${dir} is not a directory`);
	}

	return {
		...(version ? {version} : {}),
		// What a curator's own runs left behind isn't part of what's shared
		workflows: readWorkflows(dir).map((w) => ({
			name: w.name,
			description: w.description,
			...(w.app ? {app: w.app} : {}),
			...(w.params ? {params: w.params} : {}),
			steps: w.steps,
			saved_at: w.saved_at,
		})),
		notes: readAllNotes(dir).map(({app, notes}) => ({app, notes})),
	};
}

/**
 * The fleet memory as of now, without waiting: read from the directory, or from the copy cached by
 * the last refreshFleet for a URL. Undefined when none is configured or nothing is cached yet. Never
 * throws: a broken fleet memory must not stop the server from starting.
 */
export function loadFleet(spec = process.env[fleetEnv], dir = memoryDir()): Fleet | undefined {
	if (!spec) {
		return undefined;
	}

	try {
		if (isUrl(spec)) {
			const path = cachePath(dir);
			return existsSync(path) ? parseBundle(JSON.parse(readFileSync(path, 'utf8')), spec) : undefined;
		}

		return parseBundle(bundleFromDir(spec), spec);
	} catch (error) {
		console.error(`computer-use-mcp: ignoring fleet memory: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/**
 * For a URL, fetch the bundle and cache it for loadFleet. Gives up after `timeoutMs`, keeping the
 * previous copy. Returns what happened, for the log (empty when there's no URL to fetch); never throws.
 */
export async function refreshFleet(spec = process.env[fleetEnv], dir = memoryDir(), timeoutMs = 3000): Promise<string> {
	if (!spec || !isUrl(spec)) {
		return '';
	}

	try {
		const token = process.env.COMPUTER_USE_MCP_FLEET_TOKEN;
		const response = await fetch(spec, {
			signal: AbortSignal.timeout(timeoutMs),
			headers: token ? {authorization: `Bearer ${token}`} : {},
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}

		const text = await response.text();
		if (text.length > maxBundleBytes) {
			throw new Error(`bundle is ${text.length} bytes, over the ${maxBundleBytes} limit`);
		}

		const fleet = parseBundle(JSON.parse(text), spec);
		mkdirSync(dir, {recursive: true});
		const tmp = `${cachePath(dir)}.${process.pid}.tmp`;
		writeFileSync(tmp, text);
		renameSync(tmp, cachePath(dir));
		return `fleet memory ${fleet.version ?? ''} updated: ${fleet.workflows.length} workflows, ${fleet.notes.length} apps with notes`.replace('  ', ' ');
	} catch (error) {
		const why = error instanceof Error ? error.message : String(error);
		return `fleet memory not updated (${why}); ${existsSync(cachePath(dir)) ? 'using the cached copy' : 'none cached yet'}`;
	}
}
