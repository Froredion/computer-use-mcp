import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {
	mouse,
	keyboard,
	screen,
	Button,
	Key,
} from '@nut-tree-fork/nut-js';
import {execFileSync} from 'node:child_process';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {toKeys} from '../utils/xdotoolStringToKeys.js';
import {jsonResult} from '../utils/response.js';
import {encodeScreenshot, grabScreen} from '../utils/screenshot.js';
import {
	getApiImageSize, getSizeToApiScale, toLogicalPoint, type ScreenSpace,
} from '../utils/scaling.js';
import {
	drag, moveRelative, pressInPlace, type DragButton,
} from '../utils/pointer.js';
import {
	compileSequence, playWithNut, sequenceSchema, stepActions, type Sequence,
} from '../utils/sequence.js';
import {playOnMac} from '../utils/sequenceMac.js';
import {playOnWindows, winNativeInput} from '../utils/sequenceWin.js';
import {
	clickText, find, findText, focusApp, getTree, pixel, settleScreen, uiTree, waitFor, type ClickButton,
} from '../utils/perceptionActions.js';
import {
	runScript, scriptActions, validateScript, type ResolvedStep, type ScriptDeps, type ScriptResult,
} from '../utils/script.js';
import {assertPerceptionSupported, helperCall} from '../utils/perceptionHelper.js';
import {
	aimLoop, findView, viewJumped, type Gain,
} from '../utils/aim.js';
import {fillParams, MemoryStore} from '../utils/memory.js';
import {
	appScript, clipboardGet, clipboardSet, defaultLanguage, openTarget, type ScriptLanguage,
} from '../utils/native.js';
import {Learner} from '../utils/learning.js';
import {TraceRecorder, type Observation} from '../utils/trace.js';
import {runSubgoals, type Subgoal} from '../utils/subgoal.js';
import {changesOn, describeChanges, type Snapshot} from '../utils/axDiff.js';
import {toScreenshotBox} from '../utils/perception.js';
import {overlay, overlaySettings} from '../utils/overlay.js';
import {Presenter} from '../utils/presenter.js';
import {configuredDetector, type Detection, type Detector} from '../utils/detector.js';
import {walkTo, reacquire, walkAdvice} from '../utils/walk.js';
import {gameKey, turn} from '../utils/gameInput.js';
import {
	demoPaceMs, defaultHoldMs, maxHoldMs, maxPaceMs, narrate, outcomeCaption, paceSettings, plainError, type PaceSettings,
} from '../utils/narration.js';

// Configure nut-js
mouse.config.autoDelayMs = 100;
mouse.config.mouseSpeed = 1000;
keyboard.config.autoDelayMs = 10;

/**
 * Check if xdotool is available on this system.
 * Cached after first check.
 */
let xdotoolAvailable: boolean | undefined;
function hasXdotool(): boolean {
	if (xdotoolAvailable === undefined) {
		try {
			execFileSync('which', ['xdotool'], {stdio: 'ignore'});
			xdotoolAvailable = true;
		} catch {
			xdotoolAvailable = false;
		}
	}

	return xdotoolAvailable;
}

/**
 * Type text using xdotool, which correctly respects the X11 keyboard layout.
 *
 * nut-js's keyboard.type() uses libnut's typeString which maps characters to
 * X keycodes using a hardcoded US QWERTY lookup. This breaks when the X server's
 * keyboard layout differs, causing characters like : and ; to be swapped.
 * xdotool type uses XSendEvent with proper keymap lookups, so it works regardless
 * of the active keyboard layout.
 */
function xdotoolType(text: string): void {
	execFileSync('xdotool', [
		'type',
		'--clearmodifiers',
		'--delay',
		String(keyboard.config.autoDelayMs),
		'--',
		text,
	], {
		env: {...process.env, DISPLAY: process.env.DISPLAY || ':1'},
	});
}

/**
 * Get the scale factor from API image coordinates to logical screen coordinates.
 * This is the inverse of the downsampling we apply to fit API limits.
 */
async function getApiToLogicalScale(): Promise<number> {
	const logicalWidth = await screen.width();
	const logicalHeight = await screen.height();
	const apiScaleFactor = getSizeToApiScale(logicalWidth, logicalHeight);
	return 1 / apiScaleFactor;
}

// Define the action enum values
const ActionEnum = z.enum([
	'key',
	'type',
	'mouse_move',
	'left_click',
	'left_click_drag',
	'right_click_drag',
	'middle_click_drag',
	'left_mouse_down',
	'left_mouse_up',
	'mouse_move_relative',
	'aim',
	'hold_key',
	'wait',
	'right_click',
	'middle_click',
	'double_click',
	'triple_click',
	'scroll',
	'get_screenshot',
	// Aliases of get_screenshot, for habits from other computer-use tools
	'screenshot',
	'zoom',
	'get_cursor_position',
	'run_sequence',
	'ui_tree',
	'find',
	'click_text',
	'wait_for',
	'pixel',
	'focus_app',
	'open',
	'clipboard_get',
	'clipboard_set',
	'paste',
	'app_script',
	'run_script',
	'run_subgoal',
	'detect',
	'walk_to',
]);

/** A local object detector is configured (COMPUTER_USE_MCP_DETECTOR): detect and walk_to are offered. */
export function detectorOn(): boolean {
	return Boolean(process.env.COMPUTER_USE_MCP_DETECTOR);
}

const perceptionActions = new Set(['ui_tree', 'find', 'click_text', 'wait_for', 'pixel', 'focus_app']);

const actionDescription = `The action:
* key (text "ctrl+s", "Return"), type (text; \\n presses Return), hold_key (text, duration s, max 10), wait (duration s, max 10; rarely needed: get_screenshot and wait_for already wait)
* left_click, right_click, middle_click, double_click, triple_click (selects a line or cell's text): at coordinate if given
* mouse_move (coordinate), mouse_move_relative (offset [dx, dy]: raw mouse motion, turns a locked game camera, +dx right, +dy down; how far depends on the game's sensitivity, often far more than the same distance on screen, so use it to look around and aim to point at something), get_cursor_position
* aim (coordinate: a target in a game with a locked camera): turns the camera until that point is under the crosshair, checking with the screen as it goes (one call, about 0.5 s); button "left" then fires once. start_coordinate is the crosshair (default: the cursor, which a locked game holds at its centre). Use it instead of mouse_move_relative to aim at things
* left_click_drag, right_click_drag (turns a 3D/game camera by the distance dragged), middle_click_drag: from start_coordinate (default: the cursor) to coordinate, eased
* left_mouse_down / left_mouse_up (at coordinate if given), for custom drags and held clicks
* scroll: coordinate and text "up"/"down"/"left"/"right", optionally ":N" pixels (default 300), e.g. "down:500"
* get_screenshot: first waits for the screen to stop changing (up to 2 s), so don't wait before it
* ui_tree: text outline of the frontmost window (or app/window): role, label, value, state, centre and size. A few KB, no image
* find: locate text (role, app, window optional) in the Accessibility tree, then by OCR; matches best first with source "ax"/"ocr", centre, box
* click_text: find, then click the best match (button, index, offset [dx, dy] to click beside it). A covered button/link/checkbox is pressed through Accessibility instead. Errors listing candidates on a tie unless index is given
* wait_for: poll locally until text appears (gone: true: disappears), or change: {region?} sees pixels change, up to timeout s
* pixel: colour at coordinate as "#rrggbb"
* focus_app: bring app (window optional) to the front with keyboard focus, waiting up to timeout s (default 5) for one still starting; do it before typing into an app that may not be in front
* open (text: a URL, file or folder path, or an app's name; app: open it with that app): faster than clicking through the Dock, Start menu or Spotlight. Follow with wait_for
* paste (text): put text in through the clipboard with one ⌘V/Ctrl+V, far faster than type for long text; the clipboard is restored after
* clipboard_get, clipboard_set (text)
* app_script (text: the script; language: applescript, jxa or powershell, default for the platform): run it and return its output (unless the server turns it off)
* run_script: a whole job in one call (see script). run_sequence: timed, simultaneous input (see sequence)
* run_subgoal (subgoals: [{target, value?}], app optional): fill and press labelled controls by their labels, without coordinates or screenshots: a text field gets value typed, a dropdown or radio group gets the option named value, a checkbox gets true/false, a button or link (no value) is pressed. Each control is read back to check it. Stops at the first one it isn't sure of (no match, two matches, risky button like Delete/Send/Pay unless risky_ok, value didn't stick) and returns the candidates and the window's outline, so you can do that step yourself and carry on. text: wait for this text after the last subgoal
ui_tree, find, click_text, wait_for, pixel and focus_app work on macOS and Windows.${detectorOn()
	? `
* detect: what the game shows, as text: each object the local detector knows (class, box, centre, rough distance), in milliseconds, no screenshot
* walk_to (text: a class, e.g. "package"; coordinate: which one, else the nearest; distance: stop this close, default 5; press: a key to press on arrival, e.g. "e"; timeout s, default 30): walks a first-person character there by itself, steering by the detector every frame (turns to it, holds forward, steps around obstacles, follows it if it moves) and returns when it arrives or can't. One call instead of many screenshots and turns. When none is in sight, give coordinate as where it probably is (a gap between buildings, down a street): it walks toward that spot for duration s (default 5), taking the first one that comes into view. On arrival with press, it reports whether the thing is gone and any text that newly appeared (a game's "Delivered!"). In run_script, walk_to steps chain a whole errand in one call (a failed walk stops the script)`
	: ''}`;

const sequenceDescription = `For run_sequence, when input must be timed or simultaneous (walk while turning a camera, hold keys for exact times, a combo held during a drag): {"tracks": [[step, ...], ...]}. Tracks start together at t=0; a track's steps run in order. Steps: key, key_down, key_up, hold_key (text, duration), type (text), click (button?, coordinate?, count?), mouse_down / mouse_up (button?, coordinate?), mouse_move (coordinate, duration?), mouse_move_relative (offset, duration?), drag (button?, start_coordinate?, coordinate, duration?), scroll (text "down:600", coordinate?, duration?), wait (duration). Seconds and screenshot pixels; max 60 s; held keys and buttons are released at the end.
Example, walk 2 s while turning, then jump: {"tracks": [[{"action": "hold_key", "text": "w", "duration": 2}, {"action": "key", "text": "space"}], [{"action": "mouse_down", "button": "right", "coordinate": [700, 400]}, {"action": "mouse_move_relative", "offset": [300, 0], "duration": 1.5}, {"action": "mouse_up", "button": "right"}]]}`;

const scriptDescription = `For run_script: [step, ...] run in order locally, in about a second for a typical job, where a call per step costs seconds each. Use it for any job whose steps you can predict; single actions are for looking around and recovering.
A step is any single action except get_screenshot, run_script and run_sequence, with the same fields (text, coordinate, start_coordinate, offset, duration, app, window, role, index, button, gone, change, timeout), or:
* key_down / key_up (text): hold a key across later steps
* sequence (tracks): an embedded run_sequence
* assert: fail now unless text is shown (gone: true: absent) or pixel: {coordinate, color "#rrggbb", tolerance? default 8} matches
* if (a condition like assert's, timeout? s to wait for it): then: [steps], else?: [steps]. E.g. dismiss a dialog only if it shows up
* repeat: steps: [steps] until a condition ({"text": …} or {"pixel": …}, checked before each pass) holds, at most times (default 10); fails if it never does. E.g. scroll until "Settings" shows
* try: steps: [steps], catch?: [steps]: a failure inside runs catch and the script carries on
* wait_for any: ["A", "B"]: wait for whichever appears first, e.g. the next page or an error; follow with if to branch on it
Any step may have optional: true (carry on if it fails), retry: N (try again up to N times, 0.5 s apart), timeout (s; for wait_for how long to wait, default 10), note (overlay caption), and on find, click_text, wait_for or get_cursor_position save_as: "name" to use its centre later as coordinate "$name" (on pixel: its colour, for assert pixel.color "$name").
Checked before anything runs (max 200 steps counting nested ones, 120 s). Stops at the first failing step that isn't optional and returns failed_step (failed_at: the path inside blocks, e.g. "3.then.1"), error and the window's ui_tree (on_fail_screenshot: true adds a small screenshot). On success: each step's time, plus what find, pixel and ui_tree steps returned. End with a wait_for or assert that proves the job worked.
Example: [{"action": "key", "text": "cmd+l"}, {"action": "type", "text": "info.cern.ch\\n"}, {"action": "click_text", "text": "Browse the first website", "role": "link", "timeout": 15}, {"action": "wait_for", "text": "World Wide Web"}]`;

const toolDescription = `Control this computer's mouse, keyboard and screen. Coordinates are screenshot pixels (the size get_screenshot returns).
* Find and check things as text: ui_tree, find, click_text, wait_for and pixel answer in milliseconds without an image. Take a screenshot to see layout or images, or when they find nothing.
${changesOn() ? '* Actions that change the screen return changes: what appeared, went away or changed value in the window, so you often don\'t need to look again.\n' : ''}* Do a whole job in one run_script; each call costs you seconds of round trip, a script's steps take milliseconds.
* Prefer keyboard shortcuts to clicking. focus_app before typing into an app that may not be in front.
* On macOS a click on a window that isn't in front may only bring it forward: if a click seems to do nothing, check and click again.
* Screenshots mark the cursor with a red crosshair; if a click missed, correct by the whole distance to the target, not in small steps.
* For people watching or recording, and only when asked: show: true draws an agent cursor, clicks, keys and step captions on screen; for a demo also give goal, a note per step and pace_ms: ${demoPaceMs}.`;

const coordinateSchema = z
	.array(z.number())
	.length(2)
	.describe('(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates');

/** COMPUTER_USE_MCP_PLAIN=1: only the basic actions, like the reference computer-use tool. A baseline for benchmarks. */
export const plainMode = () => process.env.COMPUTER_USE_MCP_PLAIN === '1';

export const plainActions = ['key', 'type', 'mouse_move', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag', 'left_mouse_down', 'left_mouse_up', 'scroll', 'hold_key', 'wait', 'get_screenshot', 'get_cursor_position'] as const;

/**
 * The baseline tool: screenshot, mouse and keyboard only, and like the reference implementation every
 * action returns a screenshot of what it did (taken once the screen settles). No text perception,
 * scripts, memory or subgoals.
 */
export function registerPlainComputer(server: McpServer): void {
	server.registerTool(
		'computer',
		{
			title: 'Computer Control',
			description: 'Use a mouse and keyboard to interact with this computer, and take screenshots. Coordinates are screenshot pixels. Every action returns a screenshot of the result.',
			inputSchema: z.object({
				action: z.enum([...plainActions, 'screenshot', 'zoom']).describe('key (text "ctrl+s", "Return"), type (text), mouse_move, left_click, right_click, middle_click, double_click, triple_click (at coordinate if given), left_click_drag (start_coordinate to coordinate), left_mouse_down, left_mouse_up, scroll (coordinate and text "up"/"down"/"left"/"right", optionally ":N" pixels), hold_key (text, duration), wait (duration), get_screenshot, get_cursor_position'),
				coordinate: coordinateSchema.optional(),
				start_coordinate: coordinateSchema.optional(),
				text: z.string().optional(),
				duration: z.number().positive().max(10).optional(),
			}).strict(),
			annotations: {readOnlyHint: false},
		},
		async (args) => {
			const a = {...args, action: args.action === 'screenshot' || args.action === 'zoom' ? 'get_screenshot' : args.action} as ActionArgs;
			const space = await getSpace();
			const show = new Presenter(overlaySettings({}));
			await show.ready();
			if (a.action === 'get_screenshot' || a.action === 'get_cursor_position') {
				return performAction(a, space, show);
			}

			const result = await performAction(a, space, show);
			const shot = await performAction({action: 'get_screenshot'} as ActionArgs, space, show);
			return {content: [...result.content, ...shot.content]};
		},
	);
}

export function registerComputer(server: McpServer, memory = new MemoryStore(), learner = new Learner()): void {
	// With the overlay on by default, start its helper now, so the first call's events aren't lost to its start-up
	if (overlaySettings({}).show) {
		overlay.ensure();
	}

	server.registerTool(
		'computer',
		{
			title: 'Computer Control',
			description: toolDescription,
			inputSchema: z.object({
				action: ActionEnum.describe(actionDescription),
				coordinate: coordinateSchema.optional(),
				text: z.string().optional().describe('Text to type, keys to press, or for find/click_text/wait_for the text to look for (case-insensitive; exact beats prefix beats contains)'),
				start_coordinate: coordinateSchema.optional().describe('Where a *_click_drag starts (default: the cursor)'),
				offset: z.array(z.number()).length(2).optional().describe('(dx, dy): for mouse_move_relative; for click_text, click this far from the match\'s centre'),
				duration: z.number().positive().max(10).optional().describe('Seconds, for hold_key and wait'),
				// Loose here to keep the tool definition short; the handler checks the full schemas
				sequence: z.object({tracks: z.array(z.array(z.looseObject({action: z.enum(stepActions)})))}).optional().describe(sequenceDescription),
				script: z.array(z.looseObject({action: z.enum(scriptActions)})).optional().describe(scriptDescription),
				subgoals: z.array(z.object({
					target: z.string().min(1).describe('The control\'s label as shown; for radio buttons, the group\'s label'),
					value: z.union([z.string(), z.boolean()]).optional().describe('Text to type, the option to choose, or true/false for a checkbox; leave out to press'),
					risky_ok: z.boolean().optional().describe('Allow pressing a button like Delete, Send or Pay'),
				}).strict()).min(1).max(60).optional().describe('For run_subgoal: the controls to set or press, in order'),
				workflow: z.string().optional().describe('For run_script: run a saved workflow (see the memory tool) instead of script'),
				params: z.record(z.string(), z.string()).optional().describe('For run_script with workflow: values for its {{placeholders}}'),
				on_fail_screenshot: z.boolean().optional().describe('For run_script: if it fails, also return a small screenshot'),
				app: z.string().optional().describe('App to read or focus instead of the frontmost one, e.g. "Google Chrome", "Roblox Studio"'),
				window: z.string().optional().describe('Read the window whose title contains this'),
				role: z.string().optional().describe('Only match this Accessibility role: "button", "link", "textfield", "checkbox", "menuitem"… (no OCR then)'),
				index: z.number().int().min(0).optional().describe('For click_text: which match to click (0 = first)'),
				button: z.enum(['left', 'right', 'middle', 'double']).optional().describe('For click_text (default left)'),
				gone: z.boolean().optional().describe('For wait_for and assert: the text must be absent'),
				any: z.array(z.string().min(1)).min(2).max(10).optional().describe('For wait_for: wait for whichever of these texts appears first; the result names it'),
				change: z.object({
					region: z.array(z.number()).length(4).optional().describe('[x, y, width, height]; default the whole screen'),
				}).strict().optional().describe('For wait_for: wait until pixels change'),
				timeout: z.number().positive().max(120).optional().describe('For wait_for and app_script: seconds (default 10; app_script 30)'),
				distance: z.number().positive().max(100).optional().describe('For walk_to: stop this close (game units, default 5)'),
				press: z.string().optional().describe('For walk_to: a key to press on arrival, e.g. "e" to interact'),
				language: z.enum(['applescript', 'jxa', 'powershell']).optional().describe('For app_script'),
				show: z.boolean().optional().describe('Draw this call on screen for people watching (agent cursor, clicks, keys, captions); ~0.2 s per mouse action. Off unless asked'),
				real_mouse_glide: z.boolean().optional().describe('Move the real pointer smoothly instead of jumping'),
				goal: z.string().max(200).optional().describe('With show: one sentence on what a run_script/run_sequence is for, shown as a banner'),
				note: z.string().max(200).optional().describe('With show: this action\'s caption'),
				pace_ms: z.number().min(0).max(maxPaceMs).optional().describe(`With show: pause after each step so captions can be read (${demoPaceMs} for demos)`),
				hold_ms: z.number().min(0).max(maxHoldMs).optional().describe(`With show: hold the start and the result this long (default ${defaultHoldMs} when pace_ms is set)`),
			}).strict(),
			// Note: No outputSchema because this tool returns varying content types including images
			annotations: {
				readOnlyHint: false,
			},
		},
		async (args) => {
			// Names from other computer-use tools that the model reaches for: take them rather than spend a round trip on an error
			const alias = (args as {action: string}).action;
			if (alias === 'screenshot' || alias === 'zoom') {
				(args as {action: string}).action = 'get_screenshot';
			}

			const a = args as ActionArgs & {
				script?: unknown; workflow?: string; params?: Record<string, string>; on_fail_screenshot?: boolean; show?: boolean; real_mouse_glide?: boolean; goal?: string; note?: string; pace_ms?: number; hold_ms?: number;
			};
			const space = await getSpace();
			const show = new Presenter(overlaySettings(a));
			const pace = paceSettings(a);
			const goal = a.goal?.trim() || undefined;
			await show.ready();
			if (a.action === 'run_script') {
				const saved = a.workflow === undefined ? undefined : memory.getWorkflow(a.workflow);
				if (a.workflow !== undefined && !saved) {
					throw new Error(`No saved workflow named "${a.workflow}". The memory tool's list action shows what is saved.`);
				}

				if (saved && a.script !== undefined) {
					throw new Error('Pass either script or workflow, not both');
				}

				const script = saved ? fillParams(saved.steps, a.params ?? {}, saved.params) : a.script;
				if (script === undefined) {
					throw new Error('script ([step, ...]) or workflow (a saved workflow\'s name) required for run_script');
				}

				const validated = validateScript(script, space);
				if (validated.usesPerception) {
					assertPerceptionSupported();
				}

				const traced = trace.startScript();
				const watched = await snapshot();
				const result = await runScript(validated, scriptDeps(space, show, {goal, pace, traced}), {
					onFailScreenshot: a.on_fail_screenshot, paceMs: pace.paceMs, holdMs: pace.holdMs,
				});
				traceScriptEnd(traced, script as unknown[], result, saved?.name);
				if (saved) {
					memory.recordRun(saved.name, result.ok);
				}

				const kept = learner.afterScript(script as unknown[], result, {workflow: saved?.name});
				// A failed script already returns the window's outline
				return withChanges(withAppMemory(
					scriptResultToTool({...result, ...(saved ? {workflow: saved.name} : {}), ...kept}),
					learner.firstUse(saved?.app ?? learner.currentApp),
				), result.ok ? watched : undefined, space);
			}

			if (a.action === 'run_subgoal') {
				const watched = await snapshot();
				return withChanges(jsonResult(await runSubgoalTool(a as typeof a & {subgoals?: Subgoal[]}, space, show)), watched, space);
			}

			if (a.action === 'run_sequence' && a.sequence) {
				const parsed = sequenceSchema.safeParse(a.sequence);
				if (!parsed.success) {
					const issue = parsed.error.issues[0];
					throw new Error(`sequence.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}`);
				}

				a.sequence = parsed.data;
				return runSequenceShown(a, space, show, {goal, pace});
			}

			if (a.action === 'get_screenshot' || a.action === 'get_cursor_position') {
				return performAction(a, space, show);
			}

			if (goal) {
				show.goal(`Goal: ${goal}`, 2 + (pace.paceMs / 1000));
			}

			show.caption(narrate(a), {ttl: 1.5 + (pace.paceMs / 1000)});
			const watched = changeActions.has(a.action) ? await snapshot() : undefined;
			const result = await withChanges(await trace.around(a, 'call', async () => performAction(a, space, show), (r) => r.structuredContent), watched, space);
			await sleep(pace.paceMs);
			if ((a.action === 'find' || a.action === 'click_text') && result.structuredContent) {
				learner.afterFind(result.structuredContent, a.app);
			}

			// The app this call read: named, or the one ui_tree/find reports
			const read = a.app ?? (a.action === 'ui_tree' ? /^app "([^"]+)"/.exec(String(result.content[0]?.type === 'text' ? result.content[0].text : ''))?.[1] : undefined)
				?? (typeof result.structuredContent?.app === 'string' ? result.structuredContent.app : undefined);
			return withAppMemory(result, learner.firstUse(read));
		},
	);
}

type ActionArgs = {
	action: z.infer<typeof ActionEnum>;
	coordinate?: [number, number] | undefined;
	text?: string | undefined;
	start_coordinate?: [number, number] | undefined;
	offset?: [number, number] | undefined;
	duration?: number | undefined;
	sequence?: Sequence | undefined;
	app?: string | undefined;
	window?: string | undefined;
	role?: string | undefined;
	index?: number | undefined;
	button?: ClickButton | undefined;
	gone?: boolean | undefined;
	change?: {region?: number[]} | undefined;
	timeout?: number | undefined;
	language?: ScriptLanguage | undefined;
	any?: string[] | undefined;
	distance?: number | undefined;
	press?: string | undefined;
};

/**
 * Run a saved workflow (or a recent.* script memory kept) with no model involved, for
 * `computer-use-mcp run`: the same validation, runner, overlay and run counting as run_script.
 */
export async function runWorkflow(
	memory: MemoryStore,
	name: string,
	params: Record<string, string> = {},
	opts: {show?: boolean | undefined; pace_ms?: number | undefined} = {},
): Promise<ScriptResult & {workflow: string}> {
	const saved = memory.getWorkflow(name);
	if (!saved) {
		throw new Error(`No saved workflow named "${name}". \`computer-use-mcp list\` shows what is saved.`);
	}

	const space = await getSpace();
	const show = new Presenter(overlaySettings({show: opts.show}));
	const pace = paceSettings({pace_ms: opts.pace_ms});
	await show.ready();
	const validated = validateScript(fillParams(saved.steps, params, saved.params), space);
	if (validated.usesPerception) {
		assertPerceptionSupported();
	}

	const traced = trace.startScript();
	const result = await runScript(validated, scriptDeps(space, show, {goal: saved.description, pace, traced}), {paceMs: pace.paceMs, holdMs: pace.holdMs});
	traceScriptEnd(traced, validated.steps, result, saved.name);
	memory.recordRun(saved.name, result.ok);
	return {...result, workflow: saved.name};
}

async function getSpace(): Promise<ScreenSpace> {
	const scale = await getApiToLogicalScale();
	return {scale, width: await screen.width(), height: await screen.height()};
}

/** Outline a find/wait_for match (screenshot-pixel box) on the overlay. */
function showMatch(show: Presenter, scale: number, match: {box?: number[]} | undefined): void {
	const [x, y, w, h] = match?.box ?? [];
	if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
		show.box({
			x: x * scale, y: y * scale, w: w * scale, h: h * scale,
		});
	}
}

const asPoint = (c: [number, number]) => ({x: c[0], y: c[1]});

/** The game's mouse gain as the last aim measured it, so the next aim starts close to right. */
let aimGain: Gain | undefined;
/** The game view aim found (logical points), so the crosshair is known for the next aim. */
let aimView: {x: number; y: number; w: number; h: number} | undefined;
/**
 * Whether the mouse is turning a game camera (after mouse_move_relative or aim, until an absolute
 * mouse action). The OS cursor is hidden and parked somewhere arbitrary then, so the screenshot's
 * cursor marker would point at nothing: it's left off.
 */
let gameCamera = false;
const absolutePointerActions = new Set<string>(['mouse_move', 'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag', 'right_click_drag', 'middle_click_drag', 'left_mouse_down', 'left_mouse_up', 'click_text', 'scroll']);

/** Mouse counts per view point as walk_to last measured it, so the next walk starts with it. */
let walkGain: number | undefined;
const sleepMs = async (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, ms);
});

async function requireDetector(): Promise<Detector> {
	const det = await configuredDetector();
	if (!det) {
		throw new Error('No detector configured: set COMPUTER_USE_MCP_DETECTOR to a .onnx model (with its .json beside it)');
	}

	return det;
}

/** Run the detector on a region of the screen (logical points); boxes come back in the region's points. */
/** Where the frame stream's frames are handed over (a file is cheaper than base64 in JSON). */
const streamFile = join(tmpdir(), `computer-use-mcp-frame-${process.pid}.rgb`);

/**
 * Start a running capture of `region` scaled for the detector (macOS), for a loop that looks many
 * times a second: each look then takes about a millisecond instead of tens. False if unavailable
 * (other systems, or COMPUTER_USE_MCP_STREAM=0), when looks capture one frame at a time.
 */
async function startStream(det: Detector, region: {x: number; y: number; w: number; h: number}): Promise<boolean> {
	if (process.platform !== 'darwin' || process.env.COMPUTER_USE_MCP_STREAM === '0') {
		return false;
	}

	try {
		await helperCall('stream_start', {...region, maxw: Math.min(Math.round(region.w * 2), det.info.input[1])});
		return true;
	} catch {
		return false;
	}
}

async function stopStream(): Promise<void> {
	await helperCall('stream_stop', {}).catch(() => undefined);
}

async function detectIn(det: Detector, region: {x: number; y: number; w: number; h: number}, threshold = 0.35, stream = false): Promise<{dets: Detection[]; ms: number}> {
	let t: {w: number; h: number};
	let data: Uint8Array;
	if (stream) {
		// The first frame to arrive after now: never the screen from before the last action
		t = await helperCall<{w: number; h: number}>('stream_frame', {path: streamFile, after_ms: Date.now()});
		data = new Uint8Array(readFileSync(streamFile));
	} else {
		// The model's input width is enough: more pixels only cost capture time
		const maxw = Math.min(Math.round(region.w * 2), det.info.input[1]);
		const shot = await helperCall<{w: number; h: number; rgb: string}>('thumb', {...region, maxw, rgb: true});
		t = shot;
		data = new Uint8Array(Buffer.from(shot.rgb, 'base64'));
	}

	const t0 = performance.now();
	// COMPUTER_USE_MCP_WALK_FRAMES=dir: keep every frame looked at (PPM), for debugging what the detector saw
	const framesDir = process.env.COMPUTER_USE_MCP_WALK_FRAMES;
	if (framesDir) {
		writeFileSync(`${framesDir}/${Date.now()}.ppm`, Buffer.concat([Buffer.from(`P6 ${t.w} ${t.h} 255\n`), Buffer.from(data)]));
	}

	const found = await det.detect({w: t.w, h: t.h, data}, {threshold});
	const k = region.w / t.w;
	return {
		dets: found.map((d) => ({
			...d, x: d.x * k, y: d.y * k, w: d.w * k, h: d.h * k,
		})),
		ms: performance.now() - t0,
	};
}

/** The game's view (logical points): known from an earlier aim or walk, else found by turning a little. */
async function ensureGameView(space: ScreenSpace): Promise<{x: number; y: number; w: number; h: number}> {
	if (aimView) {
		return aimView;
	}

	const deps = {
		async grab(rect: {x: number; y: number; w: number; h: number}) {
			const t = await helperCall<{w: number; h: number; rgb: string}>('thumb', {...rect, maxw: rect.w, rgb: true});
			return {
				w: t.w, h: t.h, data: new Uint8Array(Buffer.from(t.rgb, 'base64')), c: 3,
			};
		},
		async move(dx: number, dy: number) {
			await moveRelative(dx, dy, {fast: true});
		},
		sleep: sleepMs,
		async grabScreen() {
			const t = await helperCall<{w: number; h: number; gray: string}>('thumb', {
				x: 0, y: 0, w: space.width, h: space.height, maxw: 640,
			});
			return {
				w: t.w, h: t.h, data: new Uint8Array(Buffer.from(t.gray, 'base64')), scale: t.w / space.width,
			};
		},
	};
	const screenSize = {width: space.width, height: space.height};
	aimView = await findView(deps, screenSize) ?? await findView(deps, screenSize, 200);
	if (!aimView) {
		throw new Error('Could not find the game view (turning the camera changed nothing on screen). Is the game focused with the mouse captured?');
	}

	return aimView;
}

/** One action, as a single tool call or a run_script step. Coordinates are screenshot pixels. */
async function performAction(args: ActionArgs, space: ScreenSpace, show: Presenter): Promise<CallToolResult> {
	const {
		action, coordinate, text, start_coordinate: startCoordinate, offset, duration, sequence,
		app, window, role, index, button, gone, change, timeout, language, any, distance, press,
	} = args;
	const {scale} = space;

	if (perceptionActions.has(action)) {
		assertPerceptionSupported();
	}

	if (absolutePointerActions.has(action) && (coordinate || action === 'click_text')) {
		gameCamera = false;
	}

	// Scale coordinates from API image space to logical screen space, and check they're on screen
	const toLogical = (c: [number, number] | undefined, name: string) => (c ? toLogicalPoint(c, name, space) : undefined);

	const scaledCoordinate = toLogical(coordinate, 'coordinate');
	const scaledStart = toLogical(startCoordinate, 'start_coordinate');

	// Implement system actions using nut-js
	switch (action) {
		case 'ui_tree':
			return {content: [{type: 'text', text: await uiTree({app, window}, space)}]};

		case 'find': {
			if (!text) {
				throw new Error('text required for find');
			}

			const found = await find(text, role, {app, window}, space);
			showMatch(show, scale, found.matches[0]);
			return jsonResult(found);
		}

		case 'click_text': {
			if (!text) {
				throw new Error('text required for click_text');
			}

			return jsonResult(await clickText({
				text, role, app, window, button, index, offset: offset && [offset[0] * scale, offset[1] * scale],
			}, space, async ({x, y, rect, method}) => {
				show.box(rect);
				// AXPress / UIA Invoke doesn't use the pointer, so it stays put; the agent cursor still goes there
				await (method !== 'mouse' ? show.glideAgentCursor({x, y}) : show.moveTo({x, y}));
				await show.click({x, y}, button === 'double' ? 'left' : button, button === 'double' ? 2 : 1);
			}));
		}

		case 'wait_for': {
			const waited = await waitFor({
				text, any, role, app, window, gone, change, timeout: timeout ?? 10,
			}, space);
			showMatch(show, scale, 'match' in waited ? waited.match : undefined);
			return jsonResult(waited);
		}

		case 'focus_app':
			return jsonResult(await focusApp({app, window}, space, timeout));

		case 'open':
			if (!text) {
				throw new Error('text required for open: a URL, a path, or an app name');
			}

			return jsonResult(await openTarget(text, app));

		case 'clipboard_get':
			return jsonResult({text: await clipboardGet()});

		case 'clipboard_set':
			if (text === undefined) {
				throw new Error('text required for clipboard_set');
			}

			await clipboardSet(text);
			return jsonResult({ok: true, chars: text.length});

		case 'paste': {
			if (!text) {
				throw new Error('text required for paste');
			}

			// Keep what was on the clipboard (if it was text) and put it back once the app has pasted
			const previous = await clipboardGet().catch(() => '');
			await clipboardSet(text);
			show.type(text);
			const keys = toKeys(process.platform === 'darwin' ? 'cmd+v' : 'ctrl+v');
			await keyboard.pressKey(...keys);
			await keyboard.releaseKey(...keys);
			await sleep(250);
			const restored = previous !== '';
			if (restored) {
				await clipboardSet(previous);
			}

			return jsonResult({ok: true, chars: text.length, clipboard_restored: restored});
		}

		case 'app_script':
			if (!text) {
				throw new Error('text required for app_script: the script to run');
			}

			return jsonResult(await appScript(text, language ?? defaultLanguage(), (timeout ?? 30) * 1000));

		case 'pixel': {
			if (!scaledCoordinate) {
				throw new Error('coordinate required for pixel');
			}

			return jsonResult({coordinate, ...await pixel(scaledCoordinate)});
		}

		case 'run_sequence': {
			if (!sequence) {
				throw new Error('sequence ({tracks: [[step, ...], ...]}) required for run_sequence');
			}

			// Validate the whole sequence before sending anything
			const compiled = compileSequence(sequence, space);
			return jsonResult(await playShown(compiled, show));
		}

		case 'key': {
			if (!text) {
				throw new Error('Text required for key');
			}

			const keys = toKeys(text);
			show.key(text);
			await keyboard.pressKey(...keys);
			await keyboard.releaseKey(...keys);

			return jsonResult({ok: true});
		}

		case 'type': {
			if (!text) {
				throw new Error('Text required for type');
			}

			show.type(text);
			if (process.platform === 'linux' && hasXdotool()) {
				xdotoolType(text);
			} else {
				// keyboard.type doesn't press Return for a newline (at least on macOS), so send one per line break
				for (const [n, line] of text.split(/\r?\n/).entries()) {
					if (n > 0) {
						// eslint-disable-next-line no-await-in-loop
						await keyboard.pressKey(Key.Return);
						// eslint-disable-next-line no-await-in-loop
						await keyboard.releaseKey(Key.Return);
					}

					if (line) {
						// eslint-disable-next-line no-await-in-loop
						await keyboard.type(line);
					}
				}
			}

			return jsonResult({ok: true});
		}

		case 'get_cursor_position': {
			const pos = await mouse.getPosition();
			// Return coordinates in API image space (scaled down from logical)
			// so Claude can correlate with what it sees in screenshots
			return jsonResult({
				x: Math.round(pos.x / scale),
				y: Math.round(pos.y / scale),
			});
		}

		case 'mouse_move': {
			if (!scaledCoordinate) {
				throw new Error('Coordinate required for mouse_move');
			}

			await show.moveTo(asPoint(scaledCoordinate));
			return jsonResult({ok: true});
		}

		case 'left_click': {
			if (scaledCoordinate) {
				await show.moveTo(asPoint(scaledCoordinate));
			}

			await show.click(scaledCoordinate && asPoint(scaledCoordinate));
			await mouse.leftClick();
			return jsonResult({ok: true});
		}

		case 'left_click_drag':
		case 'right_click_drag':
		case 'middle_click_drag': {
			if (!scaledCoordinate) {
				throw new Error(`Coordinate required for ${action}`);
			}

			const from = scaledStart ? {x: scaledStart[0], y: scaledStart[1]} : await mouse.getPosition();
			const button = action.split('_')[0] as DragButton;
			const start = {x: from.x, y: from.y};
			const to = asPoint(scaledCoordinate);
			if (show.on || show.settings.realGlide) {
				await show.moveTo(start);
			}

			await show.click(start, button);
			show.drag(start, to, dragMs(start, to));
			await drag(button, start, to);
			return jsonResult({ok: true});
		}

		case 'left_mouse_down':
		case 'left_mouse_up': {
			if (scaledCoordinate) {
				await show.moveTo(asPoint(scaledCoordinate));
			}

			if (action === 'left_mouse_down') {
				await show.click(scaledCoordinate && asPoint(scaledCoordinate));
			}

			await (action === 'left_mouse_down' ? mouse.pressButton(Button.LEFT) : mouse.releaseButton(Button.LEFT));
			return jsonResult({ok: true});
		}

		case 'mouse_move_relative': {
			if (!offset) {
				throw new Error('offset (dx, dy) required for mouse_move_relative');
			}

			gameCamera = true;
			await moveRelative(Math.round(offset[0] * scale), Math.round(offset[1] * scale));
			return jsonResult({ok: true});
		}

		case 'detect': {
			const det = await requireDetector();
			assertPerceptionSupported();
			// The game's view if aim or walk_to found it, else the whole screen (distances are then rougher)
			const region = aimView ?? {
				x: 0, y: 0, w: space.width, h: space.height,
			};
			const t0 = performance.now();
			const {dets, ms} = await detectIn(det, region);
			const toShot = (v: number) => Math.round(v / scale);
			return jsonResult({
				region: aimView ? 'game view' : 'whole screen',
				objects: dets.map((d) => ({
					class: d.cls,
					score: Math.round(d.score * 100) / 100,
					box: [toShot(region.x + d.x), toShot(region.y + d.y), toShot(d.w), toShot(d.h)],
					centre: [toShot(region.x + d.x + (d.w / 2)), toShot(region.y + d.y + (d.h / 2))],
					...(det.distance(d, region.h, region.w) === undefined ? {} : {distance: Math.round(det.distance(d, region.h, region.w)! * 10) / 10}),
				})),
				ms: {detect: Math.round(ms), total: Math.round(performance.now() - t0)},
			});
		}

		case 'walk_to': {
			const det = await requireDetector();
			if (!text) {
				throw new Error(`text required for walk_to: what to walk to, one of ${det.info.classes.join(', ')}`);
			}

			if (!det.info.classes.includes(text)) {
				throw new Error(`The detector doesn't know "${text}"; it knows ${det.info.classes.join(', ')}`);
			}

			assertPerceptionSupported();
			gameCamera = true;
			// A game that has just captured the mouse turns once on its first event (see aim): send it now
			await moveRelative(0, 0, {fast: true});
			await sleepMs(120);
			const view = await ensureGameView(space);
			const near = scaledCoordinate ? {x: scaledCoordinate[0] - view.x, y: scaledCoordinate[1] - view.y} : undefined;
			// COMPUTER_USE_MCP_WALK_TRACE=file.jsonl: every frame the loop saw, for debugging a walk
			const traceFile = process.env.COMPUTER_USE_MCP_WALK_TRACE;
			const walkId = Date.now();
			const streaming = await startStream(det, view);
			try {
				const r = await walkTo({
				// Down to 0.3, to follow a far target through frames where it scores low; a new target is only
				// chosen at 0.5 and up (a game's own pointer or crosshair can look a little like something)
					look: async () => (await detectIn(det, view, 0.3, streaming)).dets,
					trace: traceFile
						? (f) => {
							appendFileSync(traceFile, `${JSON.stringify({walk: walkId, cls: text, ...f})}\n`);
						}
						: undefined,
					distance: (d) => det.distance(d, view.h, view.w),
					turn,
					key: gameKey,
					sleep: sleepMs,
					now: () => performance.now(),
				}, {
					cls: text, view: {w: view.w, h: view.h}, near, toward: Boolean(near), towardMs: (duration ?? 5) * 1000, stopAt: distance ?? 5, gain: walkGain, timeoutMs: (timeout ?? 30) * 1000, pickScore: 0.5,
				});
				// Kept for the next walk only if it's a plausible rate (counts per point), and dropped if unmeasurable
				const plausible = r.gain !== undefined && Math.abs(r.gain) >= 0.01 && Math.abs(r.gain) <= 2;
				walkGain = r.reason?.includes('measure how far') ? undefined : (plausible ? r.gain : walkGain);
				// On arrival, press the key (to interact) and say whether the object is still there after
				let pressed: Record<string, unknown> | undefined;
				if (r.ok && press && r.box) {
					// Text before the press, to tell what it brought up ("Delivered!"); if the thing is still there and
					// nothing appeared, once more after a moment (a game may not take the key the moment it stops)
					const readText = async () => {
						try {
							const o = await helperCall<{lines: {text: string}[]}>('ocr', {...view, fast: true});
							return o.lines.map((l) => l.text.trim()).filter(Boolean);
						} catch {
							return [];
						}
					};

					const before = new Set(await readText());
					const pressOnce = async () => {
						await gameKey(press, true);
						await sleepMs(60);
						await gameKey(press, false);
						await sleepMs(350);
						return reacquire((await detectIn(det, view, 0.35, streaming)).dets, text, r.box!);
					};

					let still = await pressOnce();
					let appeared = (await readText()).filter((t) => !before.has(t));
					const presses = still && appeared.length === 0 ? 2 : 1;
					if (presses === 2) {
						await sleepMs(300);
						still = await pressOnce();
						appeared = (await readText()).filter((t) => !before.has(t));
					}

					pressed = {
						key: press,
						times: presses,
						[`${text}_gone`]: !still,
						...(appeared.length > 0 ? {new_text: appeared.slice(0, 6)} : {}),
						...(still && appeared.length === 0 ? {note: `the ${text} is still there and no new text appeared: fine for a fixed thing (a counter, a door) if the game shows its effect elsewhere; for something to pick up, the press didn't take (try again closer)`} : {}),
					};
				}

				const toShot = (v: number) => Math.round(v / scale);
				// Short of it: what's in view now, and what to do next, so the next call needn't be a screenshot
				const seen = r.ok ? [] : (await detectIn(det, view, 0.5, streaming)).dets.sort((p, q) => (q.w * q.h) - (p.w * p.h)).slice(0, 6);
				const failed = {
					in_view: seen.map((d) => `${d.cls} at (${toShot(view.x + d.x + (d.w / 2))}, ${toShot(view.y + d.y + (d.h / 2))}), ~${Math.round(det.distance(d, view.h, view.w) ?? 0)} away`),
					next: walkAdvice(r.reason, text, seen.some((d) => d.cls === text)),
				};
				return jsonResult({
					ok: r.ok,
					...(r.reason ? {error: r.reason} : {}),
					...(r.ok ? {} : failed),
					...(r.distance === undefined ? {} : {distance: r.distance}),
					...(r.box ? {box: [toShot(view.x + r.box.x), toShot(view.y + r.box.y), toShot(r.box.w), toShot(r.box.h)]} : {}),
					...(pressed ? {pressed} : {}),
					seconds: Math.round(r.ms / 100) / 10,
					frames: r.frames,
					...(r.sidesteps ? {sidesteps: r.sidesteps} : {}),
					...(r.searched_turns ? {searched_turns: r.searched_turns} : {}),
				});
			} finally {
				if (streaming) {
					await stopStream();
				}
			}
		}

		case 'aim': {
			if (!scaledCoordinate) {
				throw new Error('coordinate (the target, in screenshot pixels) required for aim');
			}

			if (button && button !== 'left' && button !== 'right') {
				throw new Error('aim fires with button "left" or "right"');
			}

			assertPerceptionSupported();
			gameCamera = true;
			const t0 = performance.now();
			const deps = {
				async grab(rect: {x: number; y: number; w: number; h: number}) {
					// In colour: a target often matches its surroundings' brightness and differs only by hue
					const t = await helperCall<{w: number; h: number; rgb: string}>('thumb', {...rect, maxw: rect.w, rgb: true});
					return {
						w: t.w, h: t.h, data: new Uint8Array(Buffer.from(t.rgb, 'base64')), c: 3,
					};
				},
				async move(dx: number, dy: number) {
					await moveRelative(dx, dy, {fast: true});
				},
				sleep: async (ms: number) => new Promise<void>((resolve) => {
					setTimeout(resolve, ms);
				}),
			};
			const screenSize = {width: space.width, height: space.height};
			const grabScreen = async () => {
				const t = await helperCall<{w: number; h: number; gray: string}>('thumb', {
					x: 0, y: 0, w: space.width, h: space.height, maxw: 640,
				});
				return {
					w: t.w, h: t.h, data: new Uint8Array(Buffer.from(t.gray, 'base64')), scale: t.w / space.width,
				};
			};

			// A game that has just captured the mouse measures its first mouse event from the cursor to
			// its view's centre, turning the camera once. Send that event now, with no motion, and
			// refuse to aim if the view jumped: the coordinate was read off a view that's gone.
			const beforeNudge = await grabScreen();
			await moveRelative(0, 0, {fast: true});
			await deps.sleep(120);
			const afterNudge = await grabScreen();
			if (viewJumped(beforeNudge, afterNudge)) {
				aimView = undefined;
				return jsonResult({
					ok: false, error: 'the view jumped as the game took the mouse (its first mouse event turns the camera); take a new screenshot and aim again', fired: false,
				});
			}

			// The crosshair is the centre of the game's view: given, remembered, or found by turning a little
			if (!scaledStart && !aimView) {
				// A bigger turn if the first changed too little (a game with low mouse sensitivity)
				aimView = await findView({...deps, grabScreen}, screenSize) ?? await findView({...deps, grabScreen}, screenSize, 200);
			}

			let crosshair: {x: number; y: number};
			if (scaledStart) {
				crosshair = {x: scaledStart[0], y: scaledStart[1]};
			} else if (aimView) {
				crosshair = {x: aimView.x + (aimView.w / 2), y: aimView.y + (aimView.h / 2)};
			} else {
				throw new Error('aim could not find the game view (turning the camera changed nothing on screen). Is the game focused with the mouse captured? Or give start_coordinate: the crosshair');
			}

			const r = await aimLoop(deps, {
				target: asPoint(scaledCoordinate), crosshair, screen: screenSize, gain: aimGain,
			});
			if (r.gain) {
				aimGain = r.gain;
			}

			if (!r.ok) {
				// Measure again next time: the view or the game may have changed
				aimView = undefined;
				aimGain = undefined;
			}

			let fired = false;
			if (r.ok && button) {
				await pressInPlace(button);
				fired = true;
			}

			return jsonResult({
				ok: r.ok,
				...(r.reason ? {error: r.reason, steps: r.steps.map((st) => [...st.counts, st.error_after ?? null]), counts_per_point: r.gain && [Math.round(r.gain.x * 1000) / 1000, Math.round(r.gain.y * 1000) / 1000]} : {}),
				off_by: Math.round(r.residual / scale),
				crosshair: [Math.round(crosshair.x / scale), Math.round(crosshair.y / scale)],
				moves: r.steps.length,
				fired,
				ms: Math.round(performance.now() - t0),
				// Where the target ended up, in screenshot pixels
				target: [Math.round(r.target.x / scale), Math.round(r.target.y / scale)],
			});
		}

		case 'hold_key': {
			if (!text) {
				throw new Error('Text required for hold_key');
			}

			if (!duration) {
				throw new Error('duration (seconds) required for hold_key');
			}

			const keys = toKeys(text);
			show.key(text, ` held ${duration}s`);
			if (winNativeInput()) {
				// By scan code, which games read, and released by the player even if something fails
				await playOnWindows(compileSequence({tracks: [[{action: 'hold_key', text, duration}]]}, space));
				return jsonResult({ok: true});
			}

			await keyboard.pressKey(...keys);
			try {
				await new Promise((resolve) => {
					setTimeout(resolve, duration * 1000);
				});
			} finally {
				await keyboard.releaseKey(...keys);
			}

			return jsonResult({ok: true});
		}

		case 'wait': {
			if (!duration) {
				throw new Error('duration (seconds) required for wait');
			}

			await new Promise((resolve) => {
				setTimeout(resolve, duration * 1000);
			});
			return jsonResult({ok: true});
		}

		case 'right_click': {
			if (scaledCoordinate) {
				await show.moveTo(asPoint(scaledCoordinate));
			}

			await show.click(scaledCoordinate && asPoint(scaledCoordinate), 'right');
			await mouse.rightClick();
			return jsonResult({ok: true});
		}

		case 'middle_click': {
			if (scaledCoordinate) {
				await show.moveTo(asPoint(scaledCoordinate));
			}

			await show.click(scaledCoordinate && asPoint(scaledCoordinate), 'middle');
			await mouse.click(Button.MIDDLE);
			return jsonResult({ok: true});
		}

		case 'triple_click':
			// One real multi-click (click state 1, 2, 3), so apps see a triple click, not three singles
			await playShown(compileSequence({tracks: [[{action: 'click', ...(coordinate ? {coordinate} : {}), count: 3}]]}, space), show);
			return jsonResult({ok: true});

		case 'double_click': {
			if (scaledCoordinate) {
				await show.moveTo(asPoint(scaledCoordinate));
			}

			await show.click(scaledCoordinate && asPoint(scaledCoordinate), 'left', 2);
			await mouse.doubleClick(Button.LEFT);
			return jsonResult({ok: true});
		}

		case 'scroll': {
			if (!scaledCoordinate) {
				throw new Error('Coordinate required for scroll');
			}

			if (!text) {
				throw new Error('Text required for scroll (direction like "up", "down:5")');
			}

			// Parse direction and optional amount from text (e.g. "down" or "down:5")
			const parts = text.split(':');
			const direction = parts[0];
			const amountStr = parts[1];
			const amount = amountStr ? parseInt(amountStr, 10) : 300;

			if (!direction) {
				throw new Error('Scroll direction required');
			}

			if (amountStr !== undefined && (isNaN(amount) || amount <= 0)) {
				throw new Error(`Invalid scroll amount: ${amountStr}`);
			}

			// Move to position first
			await show.moveTo(asPoint(scaledCoordinate));
			show.label(`scroll ${{
				up: '↑', down: '↓', left: '←', right: '→',
			}[direction.toLowerCase()] ?? direction} ${amount}`);

			// Scroll in the specified direction
			switch (direction.toLowerCase()) {
				case 'up':
					await mouse.scrollUp(amount);
					break;
				case 'down':
					await mouse.scrollDown(amount);
					break;
				case 'left':
					await mouse.scrollLeft(amount);
					break;
				case 'right':
					await mouse.scrollRight(amount);
					break;
				default:
					throw new Error(`Invalid scroll direction: ${direction}. Use "up", "down", "left", or "right"`);
			}

			return jsonResult({ok: true});
		}

		case 'run_script':
			throw new Error('run_script is handled by the tool, not as a single action');

		case 'run_subgoal':
			throw new Error('run_subgoal is handled by the tool, not as a single action');

		case 'screenshot':
		case 'zoom':
		case 'get_screenshot': {
			// Let the screen finish changing first (a page loading, a menu or sheet animating), so a
			// screenshot right after an action shows where it ended up and no fixed wait is needed
			const settled = await (async () => {
				assertPerceptionSupported();
				return settleScreen(space);
			})().catch(() => undefined);

			// Get cursor position in logical coordinates
			const cursorPos = await mouse.getPosition();

			// Capture the entire screen (may be at physical resolution, e.g. Retina or Windows display scaling),
			// then resize it into API image space, so its pixels line up with the coordinates we scale back up
			const image = await grabScreen();
			const {width: imageWidth, height: imageHeight} = getApiImageSize(await screen.width(), await screen.height());

			// The cursor is in logical coordinates; mark it in API image coordinates (not while it turns a game camera)
			const optimizedBuffer = await encodeScreenshot(image, imageWidth, imageHeight, gameCamera
				? undefined
				: {
					x: Math.floor(cursorPos.x / scale), y: Math.floor(cursorPos.y / scale),
				});

			// Convert optimized buffer to base64
			const base64Data = optimizedBuffer.toString('base64');

			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify({
							// Report the image dimensions - Claude should use coordinates within this space
							// These may differ from the actual display due to scaling for API limits
							image_width: imageWidth,
							image_height: imageHeight,
							...(gameCamera ? {cursor: 'not marked: the mouse is turning a game camera, so the crosshair is the game\'s own (the centre of its view)'} : {}),
							...(settled ? {settle_ms: settled.ms, ...(settled.settled ? {} : {still_changing: true})} : {}),
						}),
					},
					{
						type: 'image',
						data: base64Data,
						mimeType: 'image/png',
					},
				],
			};
		}
	}
}

/**
 * Trace recording for training a local action policy (docs/action-policy-plan.md). Off unless
 * COMPUTER_USE_MCP_TRACE_DIR names an existing folder.
 */
const trace = new TraceRecorder(process.env.COMPUTER_USE_MCP_TRACE_DIR?.trim() || undefined, observeScreen);

/** What a policy would see before acting: the screen (JPEG, at most 1280 wide) and the accessibility tree. */
async function observeScreen(): Promise<Observation> {
	const t0 = performance.now();
	const space = await getSpace();
	const perception = process.platform === 'darwin' || process.platform === 'win32';
	const [image, tree, cursor] = await Promise.all([
		grabScreen(),
		perception ? getTree({}).catch((error: unknown) => ({error: error instanceof Error ? error.message : String(error)})) : Promise.resolve(undefined),
		// Where a click with no coordinate lands
		mouse.getPosition().then((p) => ({x: p.x, y: p.y}), () => undefined),
	]);
	const captureMs = Math.round(performance.now() - t0);
	const jpeg = await sharp(image.data, {raw: {width: image.width, height: image.height, channels: 4}})
		.resize({width: 1280, withoutEnlargement: true})
		.removeAlpha()
		.jpeg({quality: 70})
		.toBuffer({resolveWithObject: true});
	return {
		jpeg: jpeg.data,
		tree,
		geometry: {
			platform: process.platform,
			// Steps' coordinates are screenshot pixels: logical = screenshot * scale. Tree boxes are logical.
			scale: space.scale,
			logical: {width: space.width, height: space.height},
			capture: {width: image.width, height: image.height},
			jpeg: {width: jpeg.info.width, height: jpeg.info.height},
			// Logical pixels, like the tree
			cursor,
			capture_ms: captureMs,
		},
	};
}

function traceScriptEnd(id: number, steps: unknown[], result: ScriptResult, workflow: string | undefined): void {
	const last = (steps.at(-1) ?? {}) as {action?: string};
	trace.scriptEnded(id, {
		ok: result.ok,
		workflow,
		steps: steps.length,
		failed_at: result.failed_at,
		error: result.error,
		ends_with_check: last.action === 'wait_for' || last.action === 'assert',
		elapsed_ms: result.elapsed_ms,
	});
}

/** Single actions that report what they changed (see axDiff.ts). */
const changeActions = new Set<string>(['left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag', 'key', 'type', 'paste', 'click_text', 'scroll', 'open']);

/** Apps whose tree is too slow to read twice per action (some Electron apps): skipped until then. */
const slowTrees = new Map<string, number>();
const slowTreeMs = 600;

/** The frontmost window's tree, for comparing after an action; undefined where it can't be read quickly. */
async function snapshot(): Promise<Snapshot | undefined> {
	if (!changesOn()) {
		return undefined;
	}

	try {
		assertPerceptionSupported();
		const t0 = performance.now();
		const tree = await getTree({});
		const ms = performance.now() - t0;
		if ((slowTrees.get(tree.app) ?? 0) > Date.now()) {
			return undefined;
		}

		if (ms > slowTreeMs) {
			slowTrees.set(tree.app, Date.now() + (10 * 60_000));
			return undefined;
		}

		return {app: tree.app, title: tree.window?.title, nodes: tree.nodes};
	} catch {
		return undefined;
	}
}

/**
 * Append what changed since `before` to a tool result, once the window's outline has stopped
 * changing (up to about a second), so the model can often skip the screenshot.
 */
async function withChanges(result: CallToolResult, before: Snapshot | undefined, space: ScreenSpace): Promise<CallToolResult> {
	if (!before || result.isError) {
		return result;
	}

	try {
		const opts = {
			screen: {
				x: 0, y: 0, w: space.width, h: space.height,
			}, scale: space.scale,
		};
		let after: Snapshot | undefined;
		let text: string | undefined;
		for (let i = 0; i < 6; i++) {
			// eslint-disable-next-line no-await-in-loop
			await sleep(100);
			// eslint-disable-next-line no-await-in-loop
			const next = await snapshot();
			if (!next) {
				return result;
			}

			const nextText = describeChanges(before, next, opts);
			if (after && nextText === text) {
				break;
			}

			after = next;
			text = nextText;
		}

		return text ? withText(result, 'changes', `changes:\n${text}`) : result;
	} catch {
		return result;
	}
}

/**
 * run_subgoal: the small action policy's executor (src/utils/subgoal.ts). Its clicks and keys go
 * through performAction like a script's steps, so they're recorded with the subgoal as the label.
 */
async function runSubgoalTool(
	a: {subgoals?: Subgoal[]; app?: string | undefined; window?: string | undefined; text?: string | undefined; gone?: boolean | undefined; timeout?: number | undefined},
	space: ScreenSpace,
	show: Presenter,
) {
	assertPerceptionSupported();
	if (!a.subgoals?.length) {
		throw new Error('subgoals ([{target, value?}, ...]) required for run_subgoal');
	}

	const target = {app: a.app, window: a.window};
	if (a.app) {
		await focusApp(target, space, 5);
	}

	const centre = (n: {x?: number; y?: number; w?: number; h?: number}) => toScreenshotBox({
		x: n.x ?? 0, y: n.y ?? 0, w: n.w ?? 0, h: n.h ?? 0,
	}, space.scale).center;
	const traced = trace.startScript();
	const label = (sg: Subgoal) => (sg.value === undefined ? `press ${sg.target}` : `set ${sg.target} to ${typeof sg.value === 'string' ? JSON.stringify(sg.value) : String(sg.value)}`);
	const step = async (s: Record<string, unknown>, sg: Subgoal) => {
		await trace.around(s, {script: traced, subgoal: label(sg), k: a.subgoals!.indexOf(sg)}, async () => performAction(s as ActionArgs, space, show));
	};

	const result = await runSubgoals(a.subgoals, {
		tree: async () => (await getTree(target)).nodes,
		click: async (n, sg) => step({action: 'left_click', coordinate: centre(n)}, sg),
		key: async (text, sg) => step({action: 'key', text}, sg),
		type: async (text, sg) => step({action: 'type', text}, sg),
		sleep,
		now: () => performance.now(),
		platform: process.platform,
	});
	let check: unknown;
	let {ok} = result;
	if (ok && a.text) {
		try {
			check = await waitFor({
				...target, text: a.text, gone: a.gone, timeout: a.timeout ?? 10,
			}, space);
		} catch (error) {
			ok = false;
			check = {error: error instanceof Error ? error.message : String(error)};
		}
	}

	trace.scriptEnded(traced, {
		ok,
		steps: a.subgoals.length,
		failed_at: result.escalated ? String(result.escalated.index) : undefined,
		error: result.escalated?.detail,
		ends_with_check: Boolean(a.text),
		elapsed_ms: result.elapsed_ms,
		// Per finished subgoal: read back and confirmed (true), or a press that can't be read back (null)
		subgoals_verified: result.done.map((d) => d.verified ?? null),
	});
	const escalated = result.escalated && {
		...result.escalated,
		candidates: result.escalated.candidates.map(({node, ...c}) => ({...c, center: centre(node)})),
		ui_tree: await uiTree(target, space).catch(() => undefined),
	};
	return {
		ok, done: result.done.length, of: a.subgoals.length, steps: result.done, ...(escalated ? {escalated} : {}), ...(check ? {check} : {}), elapsed_ms: result.elapsed_ms,
	};
}

/** A small JPEG of the screen, for a failed run_script that asked for one. */
async function smallScreenshot(): Promise<{data: string; mimeType: string}> {
	const image = await grabScreen();
	const jpeg = await sharp(image.data, {raw: {width: image.width, height: image.height, channels: 4}})
		.resize({width: 800, withoutEnlargement: true})
		.removeAlpha()
		.jpeg({quality: 60})
		.toBuffer();
	return {data: jpeg.toString('base64'), mimeType: 'image/jpeg'};
}

/** About how long pointer.ts's drag takes, so the overlay's cursor follows it. */
function dragMs(from: {x: number; y: number}, to: {x: number; y: number}): number {
	const steps = Math.min(60, Math.max(10, Math.round(Math.hypot(to.x - from.x, to.y - from.y) / 15)));
	return 110 + (steps * 16) + 80;
}

/** Play a compiled sequence, with the overlay showing its moves, clicks and keys as they happen. */
async function playShown(compiled: ReturnType<typeof compileSequence>, show: Presenter) {
	const nativeMac = process.platform === 'darwin' && !process.env.COMPUTER_USE_MCP_NO_NATIVE_INPUT;
	const nativeWin = winNativeInput();
	// osascript takes a moment to start before its first event
	const cancel = await show.sequence(compiled, nativeMac ? 100 : 0);
	try {
		return await (nativeMac ? playOnMac(compiled) : (nativeWin ? playOnWindows(compiled) : playWithNut(compiled)));
	} finally {
		cancel();
	}
}

const sleep = async (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, ms);
});

/** How long the outcome caption and goal banner stay after a run: the end hold, then a moment to fade. */
const outcomeTtl = (pace: PaceSettings) => (pace.holdMs / 1000) + 2.5;

/** run_sequence with its goal banner, caption, holds and outcome on the overlay. */
async function runSequenceShown(
	a: ActionArgs & {note?: string},
	space: ScreenSpace,
	show: Presenter,
	{goal, pace}: {goal: string | undefined; pace: PaceSettings},
): Promise<CallToolResult> {
	// Validate the whole sequence before showing or sending anything
	const compiled = compileSequence(a.sequence!, space);
	if (goal) {
		show.goal(`Goal: ${goal}`);
	}

	show.caption(narrate({action: 'run_sequence', note: a.note, tracks: a.sequence!.tracks}, compiled.durationMs));
	await sleep(pace.holdMs);
	try {
		const result = jsonResult(await playShown(compiled, show));
		show.caption(goal ? `Done: ${goal}` : 'Done', {tone: 'done', ttl: outcomeTtl(pace)});
		return result;
	} catch (error) {
		show.caption(`Stopped: ${plainError((error as Error).message)}`, {tone: 'failed', ttl: outcomeTtl(pace)});
		throw error;
	} finally {
		if (goal) {
			show.goal(`Goal: ${goal}`, outcomeTtl(pace));
		}

		await sleep(pace.holdMs);
	}
}

/** The real actions behind run_script. `goal` and `pace` are for the overlay's narration. */
function scriptDeps(space: ScreenSpace, show: Presenter, {goal, pace, traced}: {goal: string | undefined; pace: PaceSettings; traced?: number}): ScriptDeps {
	let steps = 0;
	return {
		async act(step: ResolvedStep) {
			if (step.action === 'key_down' || step.action === 'key_up') {
				const keys = toKeys(step.text!);
				show.key(step.text!, step.action === 'key_down' ? ' held' : ' released');
				await (step.action === 'key_down' ? keyboard.pressKey(...keys) : keyboard.releaseKey(...keys));
				return undefined;
			}

			if (step.action === 'sequence') {
				return playShown(compileSequence({tracks: step.tracks!}, space), show);
			}

			if (step.action === 'assert') {
				throw new Error('assert is run by the script runner');
			}

			const result = traced === undefined
				? await performAction(step as ActionArgs, space, show)
				: await trace.around(step as Record<string, unknown>, {script: traced}, async () => performAction(step as ActionArgs, space, show), (r) => r.structuredContent);
			if (step.action === 'ui_tree') {
				const [first] = result.content;
				return first?.type === 'text' ? first.text : undefined;
			}

			// A walk that fell short, or whose press visibly did nothing, fails the step: the script stops (or try/optional handles it)
			const walked = result.structuredContent as {ok?: boolean; error?: string; in_view?: string[]; next?: string; pressed?: {note?: string}} | undefined;
			if (step.action === 'walk_to' && walked && (walked.ok === false || walked.pressed?.note)) {
				throw new Error(walked.ok === false
					? `walk_to ${step.text ?? ''}: ${walked.error ?? 'did not get there'}${walked.in_view ? `. In view: ${walked.in_view.join('; ') || 'nothing known'}` : ''}${walked.next ? `. Next: ${walked.next}` : ''}`
					: `walk_to ${step.text ?? ''}: got there, but pressing ${step.press ?? ''} showed no effect (${walked.pressed?.note}). Look (detect or a screenshot) before going on`);
			}

			return result.structuredContent;
		},
		async textShown(step) {
			const r = await findText(step.text!, step.role, {app: step.app, window: step.window}, space);
			return r.matches.length > 0;
		},
		async pixelHex(coordinate) {
			return (await pixel(toLogicalPoint(coordinate, 'pixel.coordinate', space))).hex;
		},
		async releaseKey(text) {
			await keyboard.releaseKey(...toKeys(text));
		},
		async releaseLeftButton() {
			await mouse.releaseButton(Button.LEFT);
		},
		async failureTree() {
			assertPerceptionSupported();
			return uiTree({}, space);
		},
		screenshot: smallScreenshot,
		onStart(total) {
			steps = total;
			if (goal) {
				show.goal(`Goal: ${goal}`);
			}

			if (pace.holdMs > 0) {
				show.caption(`Starting: ${total} ${total === 1 ? 'step' : 'steps'}`);
			}
		},
		onStep(i, total, step) {
			const sequenceMs = step.action === 'sequence' ? compileSequence({tracks: step.tracks!}, space).durationMs : undefined;
			show.caption(narrate(step, sequenceMs), {progress: {i, total}});
		},
		onEnd(result) {
			show.caption(outcomeCaption(result, goal, steps), {tone: result.ok ? 'done' : 'failed', ttl: outcomeTtl(pace)});
			if (goal) {
				show.goal(`Goal: ${goal}`, outcomeTtl(pace));
			}
		},
		now: () => performance.now(),
	};
}

/**
 * Add a text block to a result. Clients that show structuredContent in place of the content
 * blocks (Claude Code does) would drop it, so it goes under `key` there too.
 */
function withText(result: CallToolResult, key: string, text: string): CallToolResult {
	return {
		...result,
		content: [...result.content, {type: 'text', text}],
		...(result.structuredContent && {structuredContent: {...result.structuredContent, [key]: text}}),
	};
}

/** Add what's saved for an app (see Learner.firstUse) to a result, as its own text block. */
function withAppMemory(result: CallToolResult, text: string | undefined): CallToolResult {
	return text ? withText(result, 'saved_for_app', text) : result;
}

/** The JSON summary first, then any ui_tree text (kept out of the JSON so it reads as plain lines), then the screenshot. */

function scriptResultToTool(r: ScriptResult & {workflow?: string; kept_as?: string}): CallToolResult {
	const {
		trees, fail_tree: failTree, fail_screenshot: shot, ...summary
	} = r;
	const content: CallToolResult['content'] = [{type: 'text', text: JSON.stringify(summary)}];
	for (const t of trees) {
		content.push({type: 'text', text: `ui_tree (step ${t.i}):\n${t.text}`});
	}

	if (failTree) {
		content.push({type: 'text', text: `ui_tree of the frontmost window when step ${r.failed_step} failed:\n${failTree}`});
	}

	if (shot) {
		content.push({type: 'image', data: shot.data, mimeType: shot.mimeType});
	}

	return {content, ...(r.ok ? {} : {isError: true})};
}
