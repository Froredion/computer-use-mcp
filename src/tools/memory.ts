import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {jsonResult} from '../utils/response.js';
import {validateScript} from '../utils/script.js';
import {Learner, parameterize} from '../utils/learning.js';
import {
	fillParams, maxNoteChars, MemoryStore, workflowLine,
} from '../utils/memory.js';

/*
 * The memory tool: save and manage what the agent learns on this computer (workflows and per-app
 * notes). Saved workflows run through the computer tool's run_script; this tool only stores them.
 */

/**
 * Steps are checked when saved, so a broken workflow fails now rather than on a later replay. Screen
 * size isn't known to matter yet (the next run may be on another display), so coordinates are only
 * checked for shape here; run_script checks them against the screen when the workflow runs.
 */
const anyScreen = {scale: 1, width: 1_000_000, height: 1_000_000};

export function checkWorkflowSteps(steps: unknown[], params: Record<string, string>): void {
	const sample = Object.fromEntries(Object.keys(params).map((k) => [k, k]));
	validateScript(fillParams(steps, sample, params), anyScreen);
}

const description = `Keep what you learn on this computer between sessions, so later jobs take fewer calls. What's saved is listed in this server's instructions at the start of every session.
* save_workflow: save a run_script that worked, under name (e.g. "chrome.open_url"), with description (one line: what it does), app (optional) and params ({"url": "the address to open"}): use "{{url}}" inside any step string where the value changes between runs. Run it later with the computer tool: {"action": "run_script", "workflow": "chrome.open_url", "params": {"url": "example.com"}}. Saving under an existing name replaces it. Scripts that work are also kept automatically as recent.* entries; to make one reusable, save_workflow with from: "recent.…" (or "last") instead of steps, and replace turning literal values into {{params}}.
* get_workflow (name): its steps, to fix or extend one. delete_workflow (name).
* note: add one short fact about app (max ${maxNoteChars} chars) that will save calls next time: where a setting lives, a control only OCR can see, a dialog that always appears, a shortcut that works.
* notes (app): an app's notes. forget_note (app, text?): remove the notes containing text, or all of the app's notes.
* list: every saved workflow and the apps with notes.
Never save passwords, tokens or personal data.`;

export function registerMemory(server: McpServer, store = new MemoryStore(), learner = new Learner()): void {
	server.registerTool(
		'memory',
		{
			title: 'Computer Memory',
			description,
			inputSchema: z.object({
				action: z.enum(['save_workflow', 'get_workflow', 'delete_workflow', 'note', 'notes', 'forget_note', 'list']),
				name: z.string().optional().describe('Workflow name, for save_workflow, get_workflow, delete_workflow'),
				description: z.string().max(300).optional().describe('For save_workflow: what it does, one line'),
				app: z.string().optional().describe('The app it\'s about: required for note, notes and forget_note; optional for save_workflow'),
				params: z.record(z.string(), z.string()).optional().describe('For save_workflow: placeholder name -> what to pass'),
				steps: z.array(z.unknown()).optional().describe('For save_workflow: the run_script steps, with {{param}} placeholders'),
				from: z.string().optional().describe('For save_workflow: instead of steps, take them from "last" (the last script that worked this session), a recent.* script, or another workflow'),
				replace: z.record(z.string(), z.string()).optional().describe('For save_workflow with from: literal value in the script -> param name, e.g. {"https://example.com/team/42": "url"}; every occurrence becomes {{url}}. Use it for whatever changes between runs and for any password or personal detail'),
				text: z.string().optional().describe('For note: the note. For forget_note: remove the notes containing this'),
			}).strict(),
			annotations: {readOnlyHint: false, destructiveHint: false},
		},
		async (a) => {
			switch (a.action) {
				case 'save_workflow': {
					if (a.from && a.steps) {
						throw new Error('Pass either steps or from, not both');
					}

					let source: unknown[] | undefined = a.steps;
					if (a.from === 'last') {
						source = learner.lastScript;
						if (!source) {
							throw new Error('No script has succeeded in this session yet, so there is no "last" to save; pass steps or a recent.* name instead');
						}
					} else if (a.from) {
						source = store.getWorkflow(a.from)?.steps;
						if (!source) {
							throw new Error(`No workflow or recent script named "${a.from}"`);
						}
					}

					const steps = a.from && source ? parameterize(source, a.replace ?? {}) : source;
					if (!a.name || !a.description || !steps) {
						throw new Error('save_workflow needs name, description and steps (or from)');
					}

					const params = a.params ?? {};
					checkWorkflowSteps(steps, params);
					const saved = store.saveWorkflow({
						name: a.name, description: a.description, app: a.app, params, steps,
					});
					return jsonResult({
						saved: a.name, ...saved, steps: steps.length, ...(a.from ? {saved_steps: steps} : {}),
					});
				}

				case 'get_workflow': {
					const w = a.name ? store.getWorkflow(a.name) : undefined;
					if (!w) {
						throw new Error(`No saved workflow named "${a.name ?? ''}"`);
					}

					return jsonResult(w);
				}

				case 'delete_workflow': {
					if (!a.name) {
						throw new Error('delete_workflow needs name');
					}

					return jsonResult({deleted: store.deleteWorkflow(a.name)});
				}

				case 'note': {
					if (!a.app || !a.text) {
						throw new Error('note needs app and text');
					}

					return jsonResult(store.addNote(a.app, a.text));
				}

				case 'notes': {
					if (!a.app) {
						throw new Error('notes needs app');
					}

					return jsonResult(store.getNotes(a.app) ?? {app: a.app, notes: []});
				}

				case 'forget_note': {
					if (!a.app) {
						throw new Error('forget_note needs app');
					}

					const result = store.forgetNotes(a.app, a.text);
					return jsonResult(result.fleet_kept
						? {...result, note: 'Notes shared by the fleet memory are read-only here; remove them there.'}
						: result);
				}

				case 'list': {
					return jsonResult({
						dir: store.dir,
						...(store.fleet ? {fleet: `${store.fleet.source}${store.fleet.version ? ` (version ${store.fleet.version})` : ''}, read-only`} : {}),
						workflows: store.listWorkflows().map((w) => `${workflowLine(w)}${w.source === 'fleet' ? ' (fleet)' : ''}`),
						notes: store.listNotes().map((n) => ({app: n.app, notes: n.notes.length})),
					});
				}
			}
		},
	);
}
