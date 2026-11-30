import {describe, it, expect} from 'vitest';
import {Key} from '@nut-tree-fork/nut-js';
import {compileSequence, sequenceSchema, type Sequence} from './sequence.js';
import {encodeForWindows} from './sequenceWin.js';
import {winKeyCode} from './winKeyCodes.js';

const space = {scale: 1, width: 1707, height: 1067};
const compile = (tracks: Sequence['tracks']) => compileSequence(sequenceSchema.parse({tracks}), space);

describe('winKeyCode', () => {
	it('gives virtual-key and set-1 scan codes by position', () => {
		expect(winKeyCode(Key.W)).toEqual([0x57, 0x11, false]);
		expect(winKeyCode(Key.A)).toEqual([0x41, 0x1E, false]);
		expect(winKeyCode(Key.M)).toEqual([0x4D, 0x32, false]);
		expect(winKeyCode(Key.Num1)).toEqual([0x31, 0x02, false]);
		expect(winKeyCode(Key.Space)).toEqual([0x20, 0x39, false]);
		expect(winKeyCode(Key.LeftShift)).toEqual([0xA0, 0x2A, false]);
		expect(winKeyCode(Key.F1)).toEqual([0x70, 0x3B, false]);
		expect(winKeyCode(Key.F10)).toEqual([0x79, 0x44, false]);
		expect(winKeyCode(Key.F12)).toEqual([0x7B, 0x58, false]);
		expect(winKeyCode(Key.F13)).toEqual([0x7C, 0x64, false]);
		expect(winKeyCode(Key.F24)).toEqual([0x87, 0x76, false]);
	});

	it('marks E0 keys as extended and the main Return as not', () => {
		expect(winKeyCode(Key.Up)).toEqual([0x26, 0x48, true]);
		expect(winKeyCode(Key.RightControl)).toEqual([0xA3, 0x1D, true]);
		expect(winKeyCode(Key.Return)).toEqual([0x0D, 0x1C, false]);
		expect(winKeyCode(Key.Enter)).toEqual([0x0D, 0x1C, true]);
		expect(winKeyCode(Key.LeftSuper)).toEqual([0x5B, 0x5B, true]);
	});

	it('covers every key toKeys can produce on a keyboard, except Fn', () => {
		const missing = Object.values(Key).filter((k): k is Key => typeof k === 'number' && !winKeyCode(k)).map((k) => Key[k]);
		expect(missing.filter((k) => !/^(Fn|NumPadEqual|Audio(Rewind|Forward|Repeat|Random))$/.test(k))).toEqual([]);
	});
});

describe('encodeForWindows', () => {
	it('encodes keys by code, moves, relative moves and buttons, and lists what may be held', () => {
		const compiled = compile([
			[{action: 'hold_key', text: 'w', duration: 0.5}],
			[{action: 'mouse_down', button: 'right', coordinate: [100, 100]}, {action: 'mouse_move_relative', offset: [30, 0], duration: 0.1}, {action: 'mouse_up', button: 'right'}],
		]);
		const {events, keys, buttons} = encodeForWindows(compiled);
		expect(keys).toEqual([[0x57, 0x11, false]]);
		expect(buttons).toEqual(['right']);
		expect(events.filter((e) => e[1] === 'k').map((e) => e.slice(2))).toEqual([[0x57, 0x11, false, true], [0x57, 0x11, false, false]]);
		const rel = events.filter((e) => e[1] === 'r');
		expect(rel.reduce((sum, e) => sum + (e[2]), 0)).toBe(30);
		expect(events.filter((e) => e[1] === 'b').map((e) => e.slice(2, 4))).toEqual([['right', true], ['right', false]]);
		expect(events.some((e) => e[1] === 'm')).toBe(true);
	});
});
