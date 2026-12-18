import {Key} from '@nut-tree-fork/nut-js';
import {toKeys} from './xdotoolStringToKeys.js';
import {comboLabel, getKeyStyle, keyLabel} from './overlay.js';

/*
 * Plain-language narration for the overlay: one sentence per step ("Clicking “Learn more”"), the
 * run's outcome ("Done: …" / "Stopped at step 4: …"), and the demo pace (pauses so a person can
 * read along). Pure, so it is unit-tested; tools/computer.ts sends the text to the overlay.
 */

/** The fields of a step (or single action) the narration reads. */
export type NarratedStep = {
	action: string;
	note?: string | undefined;
	text?: string | undefined;
	coordinate?: unknown;
	start_coordinate?: unknown;
	offset?: unknown;
	duration?: number | undefined;
	role?: string | undefined;
	app?: string | undefined;
	button?: string | undefined;
	gone?: boolean | undefined;
	change?: unknown;
	pixel?: {coordinate?: unknown; color?: string} | undefined;
	tracks?: unknown[] | undefined;
};

const curly = (s: string, max = 48) => `“${s.length > max ? `${s.slice(0, max - 1)}…` : s}”`;

/** What the common shortcuts do, keyed by their Mac label (keyLabel). */
const shortcutPurposes: Record<string, string> = {
	'⌘L': 'jump to the address bar',
	'⌘T': 'open a new tab',
	'⌘W': 'close the tab',
	'⌘N': 'open a new window',
	'⇧⌘N': 'open a new private window',
	'⌘R': 'reload the page',
	'⌘[': 'go back',
	'⌘]': 'go forward',
	'⌘←': 'go back',
	'⌘→': 'go forward',
	'⌘F': 'search on the page',
	'⌘A': 'select everything',
	'⌘C': 'copy the selection',
	'⌘X': 'cut the selection',
	'⌘V': 'paste',
	'⌘Z': 'undo',
	'⇧⌘Z': 'redo',
	'⌘S': 'save',
	'⌘O': 'open a file',
	'⌘P': 'print',
	'⌘Q': 'quit the app',
	'⌘,': 'open the settings',
	'⌘⇥': 'switch to another app',
	'⌘␣': 'open Spotlight search',
	'⇧⌘T': 'reopen the last closed tab',
	'⌃⇥': 'go to the next tab',
	'⌃⇧⇥': 'go to the previous tab',
	'⌘↩': 'confirm',
	'↩': 'confirm',
	'⎋': 'cancel or close',
	'⇥': 'move to the next field',
};

/** Keys pressed on their own, in words ("Return", not "↩"). */
const keyNames: Partial<Record<Key, string>> = {
	[Key.Return]: 'Return',
	[Key.Enter]: 'Enter',
	[Key.Tab]: 'Tab',
	[Key.Escape]: 'Escape',
	[Key.Backspace]: 'Delete',
	[Key.Delete]: 'Forward Delete',
	[Key.Space]: 'Space',
	[Key.Up]: 'the Up arrow',
	[Key.Down]: 'the Down arrow',
	[Key.Left]: 'the Left arrow',
	[Key.Right]: 'the Right arrow',
	[Key.PageUp]: 'Page Up',
	[Key.PageDown]: 'Page Down',
	[Key.Home]: 'Home',
	[Key.End]: 'End',
};

/** A key or combo as said in a sentence: "⌘L" for combos, "Return" or "W" for one key. */
export function keyWords(text: string): string {
	try {
		const keys = toKeys(text);
		const name = keys.length === 1 ? (getKeyStyle() === 'windows' ? windowsKeyNames[keys[0]!] : undefined) ?? keyNames[keys[0]!] : undefined;
		if (name) {
			return name;
		}
	} catch {
		return text;
	}

	return keyLabel(text);
}

/** On Windows the Mac's ⌘ shortcuts are Ctrl ones, and Backspace isn't called Delete. */
const windowsKeyNames: Partial<Record<Key, string>> = {
	[Key.Return]: 'Enter',
	[Key.Backspace]: 'Backspace',
	[Key.Delete]: 'Delete',
};

/** What a shortcut does, looked up by its Mac label; on Windows Ctrl stands in for ⌘ unless the Ctrl combo has its own meaning (Ctrl+Tab). */
function shortcutPurpose(text: string): string | undefined {
	const mac = keyLabel(text, 'mac');
	if (getKeyStyle() !== 'windows' || shortcutPurposes[mac]) {
		return shortcutPurposes[mac];
	}

	try {
		const asCmd = toKeys(text).map((k) => (k === Key.LeftControl || k === Key.RightControl ? Key.LeftCmd : k));
		return shortcutPurposes[comboLabel(asCmd, 'mac')];
	} catch {
		return undefined;
	}
}

/** "Pressing ⌘L to jump to the address bar", or "Pressing ⌘K" for a shortcut it doesn't know. */
export function describeKey(text: string): string {
	const purpose = shortcutPurpose(text);
	return `Pressing ${keyWords(text)}${purpose ? ` to ${purpose}` : ''}`;
}

const looksLikeAddress = (s: string) => /^(https?:\/\/\S+|www\.\S+|[\w-]+(\.[\w-]+)+(\/\S*)?)$/i.test(s);

/** "Typing the address https://example.com and pressing Return", "Typing “hello”", "Typing 3 lines of text". */
export function describeTyping(text: string): string {
	const enter = /\r?\n$/.test(text);
	const body = text.replace(/\r?\n$/, '');
	const then = enter ? ' and pressing Return' : '';
	if (body === '') {
		return enter ? 'Pressing Return' : 'Typing';
	}

	if (/\r?\n/.test(body)) {
		return `Typing ${body.split(/\r?\n/).length} lines of text${then}`;
	}

	if (looksLikeAddress(body)) {
		return `Typing the address ${body.length > 60 ? `${body.slice(0, 59)}…` : body}${then}`;
	}

	return `Typing ${curly(body.replace(/\t/g, ' '))}${then}`;
}

const roleWords: Record<string, string> = {
	textfield: 'text field',
	text_field: 'text field',
	searchfield: 'search field',
	menuitem: 'menu item',
	menubaritem: 'menu',
	checkbox: 'checkbox',
	radiobutton: 'option',
	popupbutton: 'menu button',
	combobox: 'box',
	tab: 'tab',
	link: 'link',
	button: 'button',
	image: 'image',
	slider: 'slider',
	cell: 'cell',
	row: 'row',
};

/** “Learn more”, or the “Learn more” link when a role is given. */
function target(text: string, role?: string): string {
	if (!role) {
		return curly(text);
	}

	const word = roleWords[role.toLowerCase().replace(/^ax/, '')] ?? role;
	return `the ${curly(text)} ${word}`;
}

/** Where a coordinate is, in words: "(640, 300)", or "the spot found earlier ($link)". */
function where(c: unknown): string {
	if (Array.isArray(c)) {
		return `(${c.map((n) => Math.round(Number(n))).join(', ')})`;
	}

	if (typeof c === 'string') {
		return `the spot found earlier (${c.replace(/\.center$/, '')})`;
	}

	return 'where the pointer is';
}

const at = (c: unknown) => (c === undefined ? ' where the pointer is' : ` at ${where(c)}`);
const seconds = (s: number) => `${Math.round(s * 10) / 10} ${s === 1 ? 'second' : 'seconds'}`;
const sequenceSeconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * A plain-language sentence for a step, generated from its fields: "Clicking “Learn more”",
 * "Waiting for “Example Domain” to appear". `sequenceMs` is the length of a sequence step.
 */
export function describeStep(step: NarratedStep, sequenceMs?: number): string {
	const {action, text} = step;
	const drag = (button: string) => `${button}ragging from ${step.start_coordinate === undefined ? 'the pointer' : where(step.start_coordinate)} to ${where(step.coordinate)}`;
	switch (action) {
		case 'key':
			return text ? describeKey(text) : 'Pressing a key';
		case 'type':
			return text ? describeTyping(text) : 'Typing';
		case 'key_down':
			return `Holding down ${keyWords(text ?? '')}`;
		case 'key_up':
			return `Letting go of ${keyWords(text ?? '')}`;
		case 'hold_key':
			return `Holding ${keyWords(text ?? '')}${step.duration ? ` for ${seconds(step.duration)}` : ''}`;
		case 'mouse_move':
			return `Moving the pointer to ${where(step.coordinate)}`;
		case 'mouse_move_relative': {
			const [dx = 0, dy = 0] = (step.offset as number[] | undefined) ?? [];
			return `Moving the mouse by ${dx} across and ${dy} down`;
		}

		case 'left_click':
			return `Clicking${at(step.coordinate)}`;
		case 'right_click':
			return `Right-clicking${at(step.coordinate)}`;
		case 'middle_click':
			return `Middle-clicking${at(step.coordinate)}`;
		case 'double_click':
			return `Double-clicking${at(step.coordinate)}`;
		case 'triple_click':
			return `Triple-clicking${at(step.coordinate)}`;
		case 'left_click_drag':
			return drag('D');
		case 'right_click_drag':
			return drag('Right-d');
		case 'middle_click_drag':
			return drag('Middle-d');
		case 'left_mouse_down':
			return `Pressing and holding the mouse button${at(step.coordinate)}`;
		case 'left_mouse_up':
			return `Letting go of the mouse button${step.coordinate === undefined ? '' : ` at ${where(step.coordinate)}`}`;
		case 'scroll': {
			const [direction = 'down', amount] = (text ?? '').toLowerCase().split(':');
			return `Scrolling ${direction}${amount ? ` by ${amount} pixels` : ''}`;
		}

		case 'wait':
			return step.duration ? `Waiting ${seconds(step.duration)}` : 'Waiting';
		case 'get_cursor_position':
			return 'Noting where the pointer is';
		case 'get_screenshot':
			return 'Taking a screenshot';
		case 'sequence':
		case 'run_sequence': {
			const n = step.tracks?.length ?? 0;
			const parts = [`${n} ${n === 1 ? 'track' : 'tracks'}`, ...(sequenceMs === undefined ? [] : [sequenceSeconds(sequenceMs)])];
			return `Playing a timed input sequence (${parts.join(', ')})`;
		}

		case 'ui_tree':
			return step.app ? `Reading what is in ${step.app}’s window` : 'Reading what is in the window';
		case 'find':
			return text ? `Looking for ${target(text, step.role)}` : 'Looking for something on screen';
		case 'click_text': {
			const verb = {right: 'Right-clicking', middle: 'Middle-clicking', double: 'Double-clicking'}[step.button ?? ''] ?? 'Clicking';
			return `${verb} ${target(text ?? '', step.role)}`;
		}

		case 'wait_for':
			if (!text) {
				return 'Waiting for the screen to change';
			}

			return `Waiting for ${target(text, step.role)} to ${step.gone ? 'go away' : 'appear'}`;
		case 'pixel':
			return `Checking the colour at ${where(step.coordinate)}`;
		case 'focus_app':
			return `Switching to ${step.app ?? 'the app'}`;
		case 'open':
			return `Opening ${text ?? 'it'}${step.app ? ` in ${step.app}` : ''}`;
		case 'paste':
			return `Pasting ${text && text.length > 40 ? `${text.length} characters of text` : `“${text ?? ''}”`}`;
		case 'clipboard_get':
			return 'Reading the clipboard';
		case 'clipboard_set':
			return 'Putting text on the clipboard';
		case 'app_script':
			return 'Running a script in the app';
		case 'if':
			return `Checking whether ${step.pixel ? `the colour at ${where(step.pixel.coordinate)} matches` : `${target(text ?? '', step.role)} is ${step.gone ? 'gone' : 'on screen'}`}`;
		case 'repeat':
			return 'Repeating steps until the screen is right';
		case 'try':
			return 'Trying some steps';
		case 'assert':
			if (step.pixel) {
				return `Checking that the colour at ${where(step.pixel.coordinate)} is ${step.pixel.color?.startsWith('$') ? `the one saved as ${step.pixel.color}` : step.pixel.color}`;
			}

			return `Checking that ${target(text ?? '', step.role)} is ${step.gone ? 'gone' : 'on screen'}`;
		case 'run_script':
			return 'Running a script';
		default:
			return action;
	}
}

/** The caption for a step: the AI's own note if it gave one, otherwise a generated sentence. */
export function narrate(step: NarratedStep, sequenceMs?: number): string {
	const note = step.note?.trim();
	return note ? note : describeStep(step, sequenceMs);
}

/** "Step 4 of 5" (i is 0-based). */
export function progressLabel(i: number, total: number): string {
	return `Step ${i + 1} of ${total}`;
}

/** A failed step's error in plain words, short enough for a caption. */
export function plainError(message: string): string {
	const m = message.replace(/^run_script: /, '').replace(/^step \d+ \([\w_]+\): /, '');
	const rules: [RegExp, (...g: string[]) => string][] = [
		[/timed out after ([\d.]+) s: "(.*)" never appeared/s, (s, t) => `${curly(t)} didn’t appear within ${seconds(Number(s))}`],
		[/timed out after ([\d.]+) s: "(.*)" is still showing/s, (s, t) => `${curly(t)} was still showing after ${seconds(Number(s))}`],
		[/timed out after ([\d.]+) s: the region did not change/, (s) => `the screen didn’t change within ${seconds(Number(s))}`],
		[/^No element with text "(.*)" found/s, (t) => `couldn’t find ${curly(t)} on screen`],
		[/^"(.*)" is ambiguous: (\d+) matches/s, (t, n) => `${curly(t)} matched ${n} things, so it wasn’t clear which one`],
		[/^index \d+ is out of range: "(.*)" has (\d+) match/s, (t, n) => `${curly(t)} matched only ${n} things`],
		[/^"(.*)" is covered by/s, (t) => `${curly(t)} is hidden behind something else`],
		[/^assert failed: "(.*)" is not shown/s, (t) => `${curly(t)} is not on screen`],
		[/^assert failed: "(.*)" is still shown/s, (t) => `${curly(t)} is still on screen`],
		[/^assert failed: pixel at \((.*)\) is (#\w+), expected (#\w+)/, (c, got, want) => `the colour at (${c}) is ${got}, not ${want}`],
		[/took longer than its timeout of ([\d.]+) s/, (s) => `it took longer than ${seconds(Number(s))}`],
		[/reached its ([\d.]+) s limit/, (s) => `the whole job ran past its ${Number(s)}-second limit`],
		[/^nothing matched "(.*)", so there is nothing to save/s, (t) => `nothing matched ${curly(t)}`],
	];
	for (const [pattern, say] of rules) {
		const g = pattern.exec(m);
		if (g) {
			return say(...g.slice(1));
		}
	}

	const first = m.split('\n')[0]!.replace(/\.\s.*$/, '').replace(/\.$/, '');
	return first.length > 90 ? `${first.slice(0, 89)}…` : first;
}

/** The closing caption: "Done: <goal>" or "Stopped at step 4: “X” didn’t appear within 10 seconds". */
export function outcomeCaption(result: {ok: boolean; failed_step?: number | undefined; error?: string | undefined}, goal: string | undefined, steps: number): string {
	if (result.ok) {
		return goal?.trim() ? `Done: ${goal.trim()}` : `Done: all ${steps} ${steps === 1 ? 'step' : 'steps'}`;
	}

	const where = result.failed_step === undefined ? 'Stopped' : `Stopped at step ${result.failed_step + 1}`;
	return `${where}: ${plainError(result.error ?? 'something went wrong')}`;
}

export type PaceSettings = {
	/** Pause after each step, so a person can read its caption. */
	paceMs: number;
	/** Pause at the start (goal and starting screen) and at the end (the outcome). */
	holdMs: number;
};

/** The pace to suggest for demos and recordings, and the hold that goes with it. */
export const demoPaceMs = 900;
export const defaultHoldMs = 1200;
export const maxPaceMs = 5000;
export const maxHoldMs = 10_000;

const envMs = (v: string | undefined): number | undefined => {
	if (v === undefined || v.trim() === '') {
		return undefined;
	}

	const n = Number(v);
	return Number.isFinite(n) ? n : undefined;
};

const clampMs = (v: number, max: number) => Math.max(0, Math.min(max, Math.round(v)));

/**
 * The demo pace for a call: pace_ms / hold_ms, falling back to COMPUTER_USE_MCP_PACE_MS /
 * COMPUTER_USE_MCP_HOLD_MS. Off unless set; a pace with no hold given holds for defaultHoldMs.
 */
export function paceSettings(
	args: {pace_ms?: number | undefined; hold_ms?: number | undefined},
	env: Record<string, string | undefined> = process.env,
): PaceSettings {
	const paceMs = clampMs(args.pace_ms ?? envMs(env.COMPUTER_USE_MCP_PACE_MS) ?? 0, maxPaceMs);
	const hold = args.hold_ms ?? envMs(env.COMPUTER_USE_MCP_HOLD_MS);
	return {paceMs, holdMs: clampMs(hold ?? (paceMs > 0 ? defaultHoldMs : 0), maxHoldMs)};
}
