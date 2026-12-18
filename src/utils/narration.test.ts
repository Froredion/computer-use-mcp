import {
	describe, it, expect, beforeAll, afterAll,
} from 'vitest';
import {
	defaultHoldMs, describeKey, describeStep, describeTyping, narrate, outcomeCaption, paceSettings, plainError, progressLabel,
} from './narration.js';
import {getKeyStyle, setKeyStyle} from './overlay.js';

// Keys are named in the platform's style; these expectations are written in the Mac one
const platformStyle = getKeyStyle();
beforeAll(() => {
	setKeyStyle('mac');
});
afterAll(() => {
	setKeyStyle(platformStyle);
});

describe('describeKey, Windows style', () => {
	beforeAll(() => {
		setKeyStyle('windows');
	});
	afterAll(() => {
		setKeyStyle('mac');
	});

	it('names Ctrl shortcuts by what their Mac ⌘ twins do, and keys by their Windows names', () => {
		expect(describeKey('ctrl+l')).toBe('Pressing Ctrl+L to jump to the address bar');
		expect(describeKey('ctrl+shift+t')).toBe('Pressing Ctrl+Shift+T to reopen the last closed tab');
		expect(describeKey('ctrl+Tab')).toBe('Pressing Ctrl+Tab to go to the next tab');
		expect(describeKey('Return')).toBe('Pressing Enter to confirm');
		expect(describeKey('BackSpace')).toBe('Pressing Backspace');
		expect(describeKey('ctrl+k')).toBe('Pressing Ctrl+K');
	});
});

describe('describeStep', () => {
	it('says what common shortcuts do, and just the keys for others', () => {
		expect(describeStep({action: 'key', text: 'cmd+l'})).toBe('Pressing ⌘L to jump to the address bar');
		expect(describeKey('cmd+t')).toBe('Pressing ⌘T to open a new tab');
		expect(describeKey('cmd+shift+t')).toBe('Pressing ⇧⌘T to reopen the last closed tab');
		expect(describeKey('cmd+k')).toBe('Pressing ⌘K');
		expect(describeKey('Return')).toBe('Pressing Return to confirm');
		expect(describeKey('escape')).toBe('Pressing Escape to cancel or close');
		expect(describeKey('down')).toBe('Pressing the Down arrow');
		expect(describeKey('F5')).toBe('Pressing F5');
		expect(describeKey('hyper+q')).toBe('Pressing hyper+q');
	});

	it('describes typing: addresses, text, Return, several lines', () => {
		expect(describeStep({action: 'type', text: 'https://example.com\n'})).toBe('Typing the address https://example.com and pressing Return');
		expect(describeTyping('example.com/docs')).toBe('Typing the address example.com/docs');
		expect(describeTyping('hello world')).toBe('Typing “hello world”');
		expect(describeTyping('hello world\n')).toBe('Typing “hello world” and pressing Return');
		expect(describeTyping('one\ntwo\nthree')).toBe('Typing 3 lines of text');
		expect(describeTyping('\n')).toBe('Pressing Return');
		const long = describeTyping('x '.repeat(60));
		expect(long.length).toBeLessThan(60);
		expect(long).toContain('…');
	});

	it('describes perception steps', () => {
		expect(describeStep({action: 'wait_for', text: 'Example Domains'})).toBe('Waiting for “Example Domains” to appear');
		expect(describeStep({action: 'wait_for', text: 'Loading', gone: true})).toBe('Waiting for “Loading” to go away');
		expect(describeStep({action: 'wait_for', change: {}})).toBe('Waiting for the screen to change');
		expect(describeStep({action: 'click_text', text: 'Learn more'})).toBe('Clicking “Learn more”');
		expect(describeStep({action: 'click_text', text: 'Learn more', role: 'link'})).toBe('Clicking the “Learn more” link');
		expect(describeStep({action: 'click_text', text: 'File', button: 'double'})).toBe('Double-clicking “File”');
		expect(describeStep({action: 'find', text: 'Search', role: 'textfield'})).toBe('Looking for the “Search” text field');
		expect(describeStep({action: 'assert', text: 'Saved'})).toBe('Checking that “Saved” is on screen');
		expect(describeStep({action: 'assert', text: 'Error', gone: true})).toBe('Checking that “Error” is gone');
		expect(describeStep({action: 'assert', pixel: {coordinate: [10, 20], color: '#ff0000'}})).toBe('Checking that the colour at (10, 20) is #ff0000');
		expect(describeStep({action: 'ui_tree'})).toBe('Reading what is in the window');
		expect(describeStep({action: 'pixel', coordinate: [5, 6]})).toBe('Checking the colour at (5, 6)');
	});

	it('describes mouse and timing steps', () => {
		expect(describeStep({action: 'left_click', coordinate: [640, 300]})).toBe('Clicking at (640, 300)');
		expect(describeStep({action: 'left_click'})).toBe('Clicking where the pointer is');
		expect(describeStep({action: 'right_click', coordinate: '$menu'})).toBe('Right-clicking at the spot found earlier ($menu)');
		expect(describeStep({action: 'left_click_drag', start_coordinate: [1, 2], coordinate: [3, 4]})).toBe('Dragging from (1, 2) to (3, 4)');
		expect(describeStep({action: 'scroll', text: 'down:600'})).toBe('Scrolling down by 600 pixels');
		expect(describeStep({action: 'hold_key', text: 'w', duration: 2})).toBe('Holding W for 2 seconds');
		expect(describeStep({action: 'key_down', text: 'cmd'})).toBe('Holding down ⌘');
		expect(describeStep({action: 'wait', duration: 1})).toBe('Waiting 1 second');
		expect(describeStep({action: 'sequence', tracks: [[], []]}, 2500)).toBe('Playing a timed input sequence (2 tracks, 2.5 s)');
		expect(describeStep({action: 'run_sequence', tracks: [[]]})).toBe('Playing a timed input sequence (1 track)');
	});
});

describe('narrate', () => {
	it('prefers the AI\'s own note', () => {
		expect(narrate({action: 'click_text', text: 'Learn more', note: 'Clicking “Learn more” to reach the page it links to'}))
			.toBe('Clicking “Learn more” to reach the page it links to');
		expect(narrate({action: 'click_text', text: 'Learn more', note: '  '})).toBe('Clicking “Learn more”');
	});

	it('counts steps from one', () => {
		expect(progressLabel(3, 5)).toBe('Step 4 of 5');
	});
});

describe('plainError and outcomeCaption', () => {
	it('puts common errors in plain words', () => {
		expect(plainError('wait_for timed out after 10 s: "Example Domains" never appeared (40 checks)')).toBe('“Example Domains” didn’t appear within 10 seconds');
		expect(plainError('wait_for timed out after 5 s: "Loading" is still showing (9 checks)')).toBe('“Loading” was still showing after 5 seconds');
		expect(plainError('No element with text "Buy" found (searched the Accessibility tree and on-screen text)')).toBe('couldn’t find “Buy” on screen');
		expect(plainError('"OK" is ambiguous: 3 matches. Pass index to choose one:\n…')).toBe('“OK” matched 3 things, so it wasn’t clear which one');
		expect(plainError('"Save" is covered by AXSheet "Dialog" at (1, 2), so a click would land on that instead. Close it.')).toBe('“Save” is hidden behind something else');
		expect(plainError('assert failed: "Saved" is not shown')).toBe('“Saved” is not on screen');
		expect(plainError('step 2 (key) took longer than its timeout of 3 s')).toBe('it took longer than 3 seconds');
		expect(plainError('the script reached its 120 s limit during step 9 (wait)')).toBe('the whole job ran past its 120-second limit');
		expect(plainError('Something odd happened. More detail here.\nstack')).toBe('Something odd happened');
	});

	it('says done with the goal, or where and why it stopped', () => {
		expect(outcomeCaption({ok: true}, 'open example.com', 5)).toBe('Done: open example.com');
		expect(outcomeCaption({ok: true}, undefined, 5)).toBe('Done: all 5 steps');
		expect(outcomeCaption({ok: false, failed_step: 3, error: 'No element with text "Learn more" found'}, 'x', 5))
			.toBe('Stopped at step 4: couldn’t find “Learn more” on screen');
	});
});

describe('paceSettings', () => {
	it('is off by default', () => {
		expect(paceSettings({}, {})).toEqual({paceMs: 0, holdMs: 0});
	});

	it('holds by default once a pace is set, from the call or the environment', () => {
		expect(paceSettings({pace_ms: 900}, {})).toEqual({paceMs: 900, holdMs: defaultHoldMs});
		expect(paceSettings({}, {COMPUTER_USE_MCP_PACE_MS: '700'})).toEqual({paceMs: 700, holdMs: defaultHoldMs});
		expect(paceSettings({pace_ms: 900, hold_ms: 0}, {})).toEqual({paceMs: 900, holdMs: 0});
		expect(paceSettings({hold_ms: 500}, {})).toEqual({paceMs: 0, holdMs: 500});
		expect(paceSettings({pace_ms: 0}, {COMPUTER_USE_MCP_PACE_MS: '700'})).toEqual({paceMs: 0, holdMs: 0});
	});

	it('clamps and ignores junk', () => {
		expect(paceSettings({}, {COMPUTER_USE_MCP_PACE_MS: 'slow'})).toEqual({paceMs: 0, holdMs: 0});
		expect(paceSettings({}, {COMPUTER_USE_MCP_PACE_MS: '99999', COMPUTER_USE_MCP_HOLD_MS: '99999'})).toEqual({paceMs: 5000, holdMs: 10_000});
	});
});

describe('triple_click narration', () => {
	it('says what it does', () => {
		expect(narrate({action: 'triple_click', coordinate: [10, 20]})).toMatch(/^Triple-clicking/);
	});
});
