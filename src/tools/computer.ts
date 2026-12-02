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
import sharp from 'sharp';
import {toKeys} from '../utils/xdotoolStringToKeys.js';
import {jsonResult} from '../utils/response.js';
import {encodeScreenshot, grabScreen} from '../utils/screenshot.js';
import {
	getApiImageSize, getSizeToApiScale, toLogicalPoint, type ScreenSpace,
} from '../utils/scaling.js';
import {drag, moveRelative, type DragButton} from '../utils/pointer.js';
import {
	compileSequence, playWithNut, sequenceSchema, type Sequence,
} from '../utils/sequence.js';
import {playOnMac} from '../utils/sequenceMac.js';
import {playOnWindows, winNativeInput} from '../utils/sequenceWin.js';
import {
	clickText, find, findText, focusApp, pixel, uiTree, waitFor, type ClickButton,
} from '../utils/perceptionActions.js';
import {
	runScript, scriptSchema, validateScript, type ResolvedStep, type ScriptDeps, type ScriptResult,
} from '../utils/script.js';
import {assertPerceptionSupported} from '../utils/perceptionHelper.js';
import {fillParams, MemoryStore} from '../utils/memory.js';
import {Learner} from '../utils/learning.js';
import {overlay, overlaySettings} from '../utils/overlay.js';
import {Presenter} from '../utils/presenter.js';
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
	'hold_key',
	'wait',
	'right_click',
	'middle_click',
	'double_click',
	'scroll',
	'get_screenshot',
	'get_cursor_position',
	'run_sequence',
	'ui_tree',
	'find',
	'click_text',
	'wait_for',
	'pixel',
	'focus_app',
	'run_script',
]);

const perceptionActions = new Set(['ui_tree', 'find', 'click_text', 'wait_for', 'pixel', 'focus_app']);

const actionDescription = `The action to perform. The available actions are:
* key: Press a key or key-combination on the keyboard.
* type: Type a string of text on the keyboard. A newline (\\n) presses Return.
* get_cursor_position: Get the current (x, y) pixel coordinate of the cursor on the screen.
* mouse_move: Move the cursor to a specified (x, y) pixel coordinate on the screen.
* left_click: Click the left mouse button. If coordinate is provided, moves to that position first.
* left_click_drag: Press the left button at start_coordinate (or the current cursor position if omitted), move smoothly to coordinate, and release. Works for drag-and-drop, sliders, selections and in-game drag detectors.
* right_click_drag: Same as left_click_drag with the right button. In 3D apps and games (e.g. Roblox) this rotates the camera; the camera turns by the distance dragged, not to a point.
* middle_click_drag: Same as left_click_drag with the middle button (pans in many 3D/CAD apps).
* left_mouse_down: Press and hold the left button (at coordinate if provided). Follow with mouse_move / mouse_move_relative and left_mouse_up for custom drags or held clicks.
* left_mouse_up: Release the left button (at coordinate if provided).
* mouse_move_relative: Move the mouse by offset (dx, dy) in screenshot pixels as relative motion. Use this to turn a game camera when the cursor is locked (first person, shift-lock), where absolute moves do nothing. Positive dx turns right, positive dy looks down.
* hold_key: Hold a key or key-combination (text) for duration seconds, e.g. "w" for 2 to walk forward in a game. Max 10 seconds.
* wait: Wait for duration seconds (max 10), e.g. for an animation or load, before the next screenshot.
* right_click: Click the right mouse button. If coordinate is provided, moves to that position first.
* middle_click: Click the middle mouse button. If coordinate is provided, moves to that position first.
* double_click: Double-click the left mouse button. If coordinate is provided, moves to that position first.
* scroll: Scroll the screen in a specified direction. Requires coordinate (moves there first) and text parameter with direction: "up", "down", "left", or "right". Optionally append ":N" to scroll N pixels (default 300), e.g. "down:500".
* get_screenshot: Take a screenshot of the screen.
* run_sequence: Play a timed choreography of inputs in one call, with millisecond timing and no screenshots in between (see sequence).
* ui_tree (macOS, Windows): Text outline of the frontmost window (or app) from the Accessibility API (UI Automation on Windows): role, label, value, state, and each element's centre and size in screenshot pixels. A few KB; no image.
* find (macOS, Windows): Locate text (plus optional role, app, window). Searches the Accessibility tree, then on-screen text via OCR (also when the tree has only partial matches, e.g. an open context menu, which isn't in the tree). Returns matches (best first) with source "ax"/"ocr", centre, box, confidence; an empty list if nothing matches.
* click_text (macOS, Windows): find, then click the best match's centre with the mouse (button, index optional; offset [dx, dy] clicks beside it instead, e.g. [0, -8] for a toolbar icon above a caption that isn't clickable itself). If something covers it, a button/link/checkbox is pressed through Accessibility (UI Automation on Windows) instead. Errors listing the candidates if several match equally and no index is given.
* wait_for (macOS, Windows): Poll locally until text appears (or with gone: true, disappears), or until change: {region?} sees the pixels change, up to timeout seconds. Returns how long it took; errors on timeout.
* pixel (macOS, Windows): Colour at coordinate as "#rrggbb".
* focus_app (macOS, Windows): Bring app (and its window whose title contains window, if given) to the front with keyboard focus, so following keys and clicks go there. Errors if it can't. Do this before typing into an app that may not be in front.
* run_script: Run a whole multi-step job (input and checks) in this one call, locally, with no round trip to you between steps (see script).`;

const sequenceDescription = `For run_sequence. Use it when input must be timed or simultaneous, which separate tool calls are too slow for: walking while turning a game camera, holding keys for exact times, key combos held during a drag, timed drags.
tracks all start together at t=0; steps in a track run one after another. Step actions: key, key_down, key_up, hold_key (text + duration), type (text), click (button?, coordinate?, count?), mouse_down / mouse_up (button?, coordinate?), mouse_move (coordinate, duration? = eased glide), mouse_move_relative (offset, duration?), drag (button?, start_coordinate?, coordinate, duration?), scroll (text "down:600", coordinate?, duration?), wait (duration). Durations are seconds; coordinates and offsets are screenshot pixels. Max 60 s in total. Keys or buttons still held at the end are released. Returns planned vs actual time and the timing drift; take a screenshot afterwards to see the result.
Example, walk forward 2 s while right-dragging the camera to turn, then jump:
{"tracks": [[{"action": "hold_key", "text": "w", "duration": 2}, {"action": "key", "text": "space"}], [{"action": "wait", "duration": 0.3}, {"action": "mouse_down", "button": "right", "coordinate": [700, 400]}, {"action": "mouse_move_relative", "offset": [300, 0], "duration": 1.5}, {"action": "mouse_up", "button": "right"}]]}`;

const scriptDescription = `For run_script: steps run in order, locally, in about a second for a typical job, where one tool call per step costs several seconds each. Use it for any job whose steps you can predict (open a URL, fill a form, go through a menu, click then wait for the result); take single actions only to look around first or to recover.
Steps: any single action above except get_screenshot, run_sequence and run_script, with the same fields (key, type, left_click, scroll, hold_key, wait, ui_tree, find, click_text, wait_for, pixel, …), plus:
* key_down / key_up (text): hold a key or combo across later steps, e.g. cmd while clicking several items.
* sequence (tracks): an embedded run_sequence, same tracks and timing.
* assert: check now, without waiting, and fail the script if false: text (with gone: true to require it absent; role/app/window optional), or pixel: {coordinate, color "#rrggbb", tolerance? (per channel, default 8)}.
Any step may have note: a short plain-language sentence shown on the overlay while it runs (see below), optional: true (a failure is noted and the script carries on) and timeout (seconds; for wait_for how long to wait, default 10; otherwise a cap on the step). save_as: "name" on find, click_text, wait_for or get_cursor_position keeps the best match's centre for a later coordinate "$name" (a find with save_as fails if nothing matches); on pixel it keeps the colour, for assert pixel.color "$name".
The whole script is checked before anything runs (max 200 steps, 120 s). It stops at the first failing step that isn't optional and returns failed_step, error and the frontmost window's ui_tree, so you can fix it in one more call (on_fail_screenshot: true adds a small screenshot). Keys and the mouse button it left held are released. On success it returns each step's time and the data of steps that return some (find matches with their value, e.g. a text field's contents; pixel colours; ui_tree text).
Example, open a page and follow a link:
[{"action": "key", "text": "cmd+l"}, {"action": "type", "text": "info.cern.ch\\n"}, {"action": "wait_for", "text": "Browse the first website", "role": "link", "timeout": 15}, {"action": "click_text", "text": "Browse the first website", "role": "link"}, {"action": "wait_for", "text": "World Wide Web"}, {"action": "find", "text": "Address and search bar", "role": "textfield"}]`;

const toolDescription = `Use a mouse and keyboard to interact with a computer, and take screenshots.
* This is an interface to a desktop GUI. You do not have access to a terminal or applications menu. You must click on desktop icons to start applications.
* Always prefer using keyboard shortcuts rather than clicking, where possible.
* If you see boxes with two letters in them, typing these letters will click that element. Use this instead of other shortcuts or clicking, where possible.
* Some applications may take time to start or process actions, so you may need to wait and take successive screenshots to see the results of your actions. E.g. if you click on Firefox and a window doesn't open, try taking another screenshot.
* Whenever you intend to move the cursor to click on an element like an icon, you should consult a screenshot to determine the coordinates of the element before moving the cursor.
* If you tried clicking on a program or link but it failed to load, even after waiting, try adjusting your cursor position so that the tip of the cursor visually falls on the element that you want to click.
* Make sure to click any buttons, links, icons, etc with the cursor tip in the center of the element. Don't click boxes on their edges unless asked.

Window focus:
* On macOS, clicking on a window that is not focused (e.g. behind another application) may only bring that window to the front without triggering the actual click on the element. If your click doesn't seem to have had an effect, take a screenshot to verify and click again — the window should now be focused and the second click will register.

Using the crosshair:
* Screenshots show a red crosshair at the current cursor position.
* After clicking, check where the crosshair appears vs your target. If it missed, adjust coordinates proportionally to the distance - start with large adjustments and refine. Avoid small incremental changes when the crosshair is far from the target (distances are often further than you expect).
* Consider display dimensions when estimating positions. E.g. if it's 90% to the bottom of the screen, the coordinates should reflect this.

Finding and checking without screenshots (macOS, Windows):
* Prefer ui_tree, find, click_text, wait_for and pixel over get_screenshot for locating and checking things: they answer in milliseconds as text, in the same screenshot coordinates. Take a screenshot when you need to see layout or images, or when they find nothing.
* Example: {"action": "click_text", "text": "Export", "role": "button"}, then {"action": "wait_for", "text": "Export complete", "timeout": 30}.

Doing a whole job in one call:
* When you can predict the steps of a job, send them all as one run_script instead of one call per step: each call costs you seconds of round trip, while a script runs its steps in milliseconds each and stops with the reason and a ui_tree if anything goes wrong.

Showing a person what you do (macOS, Windows):
* show: true on any call draws an on-screen overlay for people watching or recording: a pink agent cursor that glides to each target before the click (~0.2 s per mouse action), click ripples, the keys and text being typed, and a plain-language caption of each step with its progress ("Step 4 of 5"). It never appears in what ui_tree, find, wait_for or pixel read. real_mouse_glide: true moves the real pointer smoothly instead of jumping. Leave both off unless asked; the server may also have them on by default.
* When recording or demoing to a person, make it followable: pass show: true; a goal on run_script or run_sequence (one plain sentence, e.g. "open info.cern.ch and follow its 'Browse the first website' link"), shown as a banner for the whole run and as "Done: <goal>" at the end; a note on each step whose purpose isn't obvious from the action (e.g. "Clicking 'Browse the first website' to open the very first web page"); steps without one get a generated sentence ("Pressing ⌘L to jump to the address bar"); and pace_ms: ${demoPaceMs}, which pauses after each step so the caption can be read and holds the start and the result for ${defaultHoldMs} ms (hold_ms). The pauses don't count toward any timeout.`;

const coordinateSchema = z
	.array(z.number())
	.length(2)
	.describe('(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates');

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
				text: z.string().optional().describe('Text to type or key command to execute. For find, click_text and wait_for: the text to look for (case-insensitive; exact matches rank above prefix, then contains)'),
				start_coordinate: coordinateSchema.optional().describe('(x, y): Where a *_click_drag starts. Defaults to the current cursor position.'),
				offset: z.array(z.number()).length(2).optional().describe('(dx, dy) in screenshot pixels: relative movement for mouse_move_relative; for click_text, click this far from the match\'s centre (a toolbar icon above its caption)'),
				duration: z.number().positive().max(10).optional().describe('Seconds, for hold_key and wait'),
				sequence: sequenceSchema.optional().describe(sequenceDescription),
				script: scriptSchema.optional().describe(scriptDescription),
				workflow: z.string().optional().describe('For run_script: run a saved workflow (see the memory tool) instead of script'),
				params: z.record(z.string(), z.string()).optional().describe('For run_script with workflow: values for its {{placeholders}}'),
				on_fail_screenshot: z.boolean().optional().describe('For run_script: if it fails, also return a small screenshot'),
				app: z.string().optional().describe('For ui_tree, find, click_text, wait_for, focus_app: app name (e.g. "Google Chrome", "Finder", "Roblox Studio") to look in instead of the frontmost app'),
				window: z.string().optional().describe('For ui_tree, find, click_text, wait_for: read the window whose title contains this, instead of the focused one'),
				role: z.string().optional().describe('For find, click_text, wait_for: only match elements of this Accessibility role, e.g. "button", "link", "textfield", "checkbox", "menuitem" (Accessibility only, so no OCR fallback)'),
				index: z.number().int().min(0).optional().describe('For click_text: which of find\'s matches to click (0 = first), when several match'),
				button: z.enum(['left', 'right', 'middle', 'double']).optional().describe('For click_text: mouse button, or "double" for a double click. Default left'),
				gone: z.boolean().optional().describe('For wait_for with text: wait until the text is no longer shown'),
				change: z.object({
					region: z.array(z.number()).length(4).optional().describe('[x, y, width, height] in screenshot pixels; default the whole screen'),
				}).strict().optional().describe('For wait_for: wait until the pixels in region change'),
				timeout: z.number().positive().max(120).optional().describe('For wait_for: seconds to wait before giving up (default 10, max 120)'),
				show: z.boolean().optional().describe('Show what this call does on screen for people watching or recording (macOS, Windows): agent cursor, click ripples, key HUD, step captions. Adds a ~0.2 s glide before each mouse action. Default: the server\'s COMPUTER_USE_MCP_OVERLAY setting (off unless set)'),
				real_mouse_glide: z.boolean().optional().describe('Move the real pointer smoothly to each target instead of jumping. Default: COMPUTER_USE_MCP_GLIDE (off unless set)'),
				goal: z.string().max(200).optional().describe('For run_script and run_sequence, with the overlay on: what the whole run is for, in one plain sentence. Shown as a banner at the top for the whole run, then as "Done: <goal>"'),
				note: z.string().max(200).optional().describe('With the overlay on: a plain-language caption for this action or run_sequence, instead of the generated one'),
				pace_ms: z.number().min(0).max(maxPaceMs).optional().describe(`Demo pace: pause this long after each step (or after a single action) so a person can read the caption; ${demoPaceMs} suits recordings. Pauses don't count toward timeouts. Default: COMPUTER_USE_MCP_PACE_MS (off unless set)`),
				hold_ms: z.number().min(0).max(maxHoldMs).optional().describe(`For run_script and run_sequence: hold the start (goal and starting screen) and the end (the result) this long. Default: COMPUTER_USE_MCP_HOLD_MS, else ${defaultHoldMs} when pace_ms is set, else 0`),
			}).strict(),
			// Note: No outputSchema because this tool returns varying content types including images
			annotations: {
				readOnlyHint: false,
			},
		},
		async (args) => {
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

				const result = await runScript(validated, scriptDeps(space, show, {goal, pace}), {
					onFailScreenshot: a.on_fail_screenshot, paceMs: pace.paceMs, holdMs: pace.holdMs,
				});
				if (saved) {
					memory.recordRun(saved.name, result.ok);
				}

				const kept = learner.afterScript(script as unknown[], result, {workflow: saved?.name});
				return withAppMemory(
					scriptResultToTool({...result, ...(saved ? {workflow: saved.name} : {}), ...kept}),
					learner.firstUse(saved?.app ?? learner.currentApp),
				);
			}

			if (a.action === 'run_sequence' && a.sequence) {
				return runSequenceShown(a, space, show, {goal, pace});
			}

			if (a.action === 'get_screenshot' || a.action === 'get_cursor_position') {
				return performAction(a, space, show);
			}

			if (goal) {
				show.goal(`Goal: ${goal}`, 2 + (pace.paceMs / 1000));
			}

			show.caption(narrate(a), {ttl: 1.5 + (pace.paceMs / 1000)});
			const result = await performAction(a, space, show);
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
};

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

/** One action, as a single tool call or a run_script step. Coordinates are screenshot pixels. */
async function performAction(args: ActionArgs, space: ScreenSpace, show: Presenter): Promise<CallToolResult> {
	const {
		action, coordinate, text, start_coordinate: startCoordinate, offset, duration, sequence,
		app, window, role, index, button, gone, change, timeout,
	} = args;
	const {scale} = space;

	if (perceptionActions.has(action)) {
		assertPerceptionSupported();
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
				text, role, app, window, gone, change, timeout: timeout ?? 10,
			}, space);
			showMatch(show, scale, 'match' in waited ? waited.match : undefined);
			return jsonResult(waited);
		}

		case 'focus_app':
			return jsonResult(await focusApp({app, window}, space));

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

			await moveRelative(Math.round(offset[0] * scale), Math.round(offset[1] * scale));
			return jsonResult({ok: true});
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

		case 'get_screenshot': {
			// Get cursor position in logical coordinates
			const cursorPos = await mouse.getPosition();

			// Capture the entire screen (may be at physical resolution, e.g. Retina or Windows display scaling),
			// then resize it into API image space, so its pixels line up with the coordinates we scale back up
			const image = await grabScreen();
			const {width: imageWidth, height: imageHeight} = getApiImageSize(await screen.width(), await screen.height());

			// The cursor is in logical coordinates; mark it in API image coordinates
			const optimizedBuffer = await encodeScreenshot(image, imageWidth, imageHeight, {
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
function scriptDeps(space: ScreenSpace, show: Presenter, {goal, pace}: {goal: string | undefined; pace: PaceSettings}): ScriptDeps {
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

			const result = await performAction(step as ActionArgs, space, show);
			if (step.action === 'ui_tree') {
				const [first] = result.content;
				return first?.type === 'text' ? first.text : undefined;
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

/** The JSON summary first, then any ui_tree text (kept out of the JSON so it reads as plain lines), then the screenshot. */
/** Add what's saved for an app (see Learner.firstUse) to a result, as its own text block. */
function withAppMemory(result: CallToolResult, text: string | undefined): CallToolResult {
	return text ? {...result, content: [...result.content, {type: 'text', text}]} : result;
}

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
