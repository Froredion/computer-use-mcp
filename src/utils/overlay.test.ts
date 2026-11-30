import {describe, it, expect} from 'vitest';
import {Key} from '@nut-tree-fork/nut-js';
import {
	actionLabel, defaultGlideMs, glideDuration, keyGlyph, keyLabel, overlaySettings, sequenceOverlay, stepCaption, typedLabel,
} from './overlay.js';
import {compileSequence, sequenceSchema, type Sequence} from './sequence.js';

const space = {scale: 1, width: 1464, height: 823};
const compile = (tracks: Sequence['tracks']) => compileSequence(sequenceSchema.parse({tracks}), space);

describe('overlaySettings', () => {
	it('is off by default', () => {
		expect(overlaySettings({}, {})).toEqual({show: false, realGlide: false, glideMs: defaultGlideMs});
	});

	it('turns on from the environment, and a per-call flag overrides it either way', () => {
		const env = {COMPUTER_USE_MCP_OVERLAY: '1', COMPUTER_USE_MCP_GLIDE: 'true', COMPUTER_USE_MCP_GLIDE_MS: '350'};
		expect(overlaySettings({}, env)).toEqual({show: true, realGlide: true, glideMs: 350});
		expect(overlaySettings({show: false, real_mouse_glide: false}, env)).toMatchObject({show: false, realGlide: false});
		expect(overlaySettings({show: true}, {})).toMatchObject({show: true, realGlide: false});
		expect(overlaySettings({}, {COMPUTER_USE_MCP_OVERLAY: '0'}).show).toBe(false);
		expect(overlaySettings({}, {COMPUTER_USE_MCP_OVERLAY: 'false'}).show).toBe(false);
	});

	it('clamps the glide time and ignores junk', () => {
		expect(overlaySettings({}, {COMPUTER_USE_MCP_GLIDE_MS: '99999'}).glideMs).toBe(1000);
		expect(overlaySettings({}, {COMPUTER_USE_MCP_GLIDE_MS: '-5'}).glideMs).toBe(0);
		expect(overlaySettings({}, {COMPUTER_USE_MCP_GLIDE_MS: 'fast'}).glideMs).toBe(defaultGlideMs);
		expect(overlaySettings({}, {COMPUTER_USE_MCP_GLIDE_MS: ''}).glideMs).toBe(defaultGlideMs);
	});
});

describe('glideDuration', () => {
	it('glides the full time unless the cursor is already there', () => {
		expect(glideDuration(undefined, {x: 10, y: 10}, 200)).toBe(200);
		expect(glideDuration({x: 0, y: 0}, {x: 400, y: 300}, 200)).toBe(200);
		expect(glideDuration({x: 400, y: 300}, {x: 401, y: 301}, 200)).toBe(0);
	});
});

describe('keyLabel', () => {
	it('shows combos Mac style, modifiers in Mac order', () => {
		expect(keyLabel('cmd+l')).toBe('⌘L');
		expect(keyLabel('cmd+shift+t')).toBe('⇧⌘T');
		expect(keyLabel('shift+ctrl+alt+cmd+a')).toBe('⌃⌥⇧⌘A');
		expect(keyLabel('Return')).toBe('↩');
		expect(keyLabel('ctrl+Tab')).toBe('⌃⇥');
		expect(keyLabel('escape')).toBe('⎋');
		expect(keyLabel('F5')).toBe('F5');
		expect(keyLabel('cmd+1')).toBe('⌘1');
		expect(keyLabel('cmd+left')).toBe('⌘←');
		expect(keyLabel('shift')).toBe('⇧');
	});

	it('falls back to the text for keys it cannot parse', () => {
		expect(keyLabel('hyper+q')).toBe('hyper+q');
	});

	it('names keys without a glyph', () => {
		expect(keyGlyph(Key.NumPad3)).toBe('Num 3');
		expect(keyGlyph(Key.Slash)).toBe('/');
	});
});

describe('typedLabel', () => {
	it('shows line breaks and tabs, drops other control characters', () => {
		expect(typedLabel('https://example.com\n')).toBe('https://example.com↩');
		expect(typedLabel('a\tb\r\nc\u0007')).toBe('a⇥b↩c');
	});
});

describe('actionLabel and stepCaption', () => {
	it('describes steps briefly', () => {
		expect(stepCaption(2, 7, {action: 'click_text', text: 'Learn more'})).toBe('3/7 click_text "Learn more"');
		expect(actionLabel({action: 'key', text: 'cmd+l'})).toBe('key ⌘L');
		expect(actionLabel({action: 'hold_key', text: 'w', duration: 2})).toBe('hold_key W 2s');
		expect(actionLabel({action: 'type', text: 'https://example.com\n'})).toBe('type "https://example.com↩"');
		expect(actionLabel({action: 'left_click', coordinate: [640, 300]})).toBe('left_click (640, 300)');
		expect(actionLabel({action: 'left_click', coordinate: '$link'})).toBe('left_click $link');
		expect(actionLabel({action: 'wait_for', text: 'Loading', gone: true})).toBe('wait_for "Loading" gone');
		expect(actionLabel({action: 'wait_for', change: {}})).toBe('wait_for change');
		expect(actionLabel({action: 'wait', duration: 0.5})).toBe('wait 0.5s');
		expect(actionLabel({action: 'ui_tree'})).toBe('ui_tree');
	});

	it('shortens long text', () => {
		const label = actionLabel({action: 'type', text: 'x'.repeat(100)});
		expect(label.length).toBeLessThan(50);
		expect(label).toContain('…');
	});
});

describe('sequenceOverlay', () => {
	it('shows absolute moves with their duration, clicks where the cursor is, keys and typed text', () => {
		const events = sequenceOverlay(compile([
			[
				{action: 'mouse_move', coordinate: [300, 200], duration: 0.5},
				{action: 'click'},
				{action: 'key', text: 'cmd+a'},
				{action: 'type', text: 'hi'},
			],
		]), {x: 0, y: 0});
		expect(events.map((e) => e.ev.cmd)).toEqual(['move', 'click', 'key', 'key', 'type']);
		expect(events[0]).toEqual({
			t: 0, ev: {
				cmd: 'move', x: 300, y: 200, ms: 500,
			},
		});
		expect(events[1]!.ev).toMatchObject({
			cmd: 'click', x: 300, y: 200, button: 'left',
		});
		expect(events.filter((e) => e.ev.cmd === 'key').map((e) => (e.ev as {text: string}).text)).toEqual(['⌘', '⌘A']);
		expect(events.at(-1)!.ev).toMatchObject({cmd: 'type', text: 'hi'});
	});

	it('follows relative moves from the start position, thinned out', () => {
		const events = sequenceOverlay(compile([[{action: 'mouse_move_relative', offset: [300, 0], duration: 1}]]), {x: 100, y: 100});
		const moves = events.filter((e) => e.ev.cmd === 'move');
		expect(moves.length).toBeGreaterThan(5);
		expect(moves.length).toBeLessThanOrEqual(25);
		expect(moves.at(-1)!.ev).toMatchObject({y: 100});
		expect((moves.at(-1)!.ev as {x: number}).x).toBeGreaterThan(300);
	});
});
