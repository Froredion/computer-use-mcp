import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {describe, it, expect} from 'vitest';

// The overlay helper's placement of the banner, narration and key HUD (Layout in
// helper/overlay-helper.swift), checked through its `--layout` mode. Needs `npm run build` on macOS.
const helper = fileURLToPath(new URL('../../dist/bin/overlay-helper', import.meta.url));

type Rect = [number, number, number, number];
type Placed = {
	area: Rect; captionTop: number; goalTop: number; left: number; wrapped: string;
};

const layout = (cases: {usable: Rect; windows: Rect[]; height?: number; width?: number}[]): Placed[] =>
	execFileSync(helper, ['--layout'], {input: `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`, encoding: 'utf8'})
		.trim().split('\n').map((l) => JSON.parse(l) as Placed);

// A 2560x1440 screen with a 25-point menu bar and an 80-point Dock
const usable: Rect = [0, 25, 2560, 1335];

describe.skipIf(process.platform !== 'darwin' || !existsSync(helper))('overlay layout', () => {
	it('anchors captions to a small window (Calculator) instead of the bottom of the screen', () => {
		const calculator: Rect = [1800, 500, 230, 400];
		const [p] = layout([{
			usable, windows: [calculator], height: 140, width: 600,
		}]);
		// Widened round the window's centre, at the window's height
		expect(p!.area).toEqual([1915 - 360, 500, 720, 400]);
		// Narration just below the window, banner just above it, pill centred on the window
		expect(p!.captionTop).toBe(910);
		expect(p!.goalTop).toBe(500 - 140 - 8);
		expect(p!.left).toBe(1915 - 300);
	});

	it('keeps a small window\'s captions on screen at the screen edges', () => {
		const [right, bottom, top] = layout([
			{
				usable, windows: [[2400, 500, 150, 300]], height: 140, width: 700,
			},
			{
				usable, windows: [[100, 1200, 230, 160]], height: 140, width: 600,
			},
			{
				usable, windows: [[100, 25, 230, 160]], height: 140, width: 600,
			},
		]);
		expect(right!.area[0] + right!.area[2]).toBeLessThanOrEqual(2560);
		expect(right!.left + 700).toBeLessThanOrEqual(2560);
		expect(bottom!.area[0]).toBeGreaterThanOrEqual(0);
		expect(bottom!.captionTop + 140).toBeLessThanOrEqual(1360);
		expect(top!.goalTop).toBeGreaterThanOrEqual(25);
	});

	it('uses a large window as it is, and the screen with no usable window', () => {
		const [big, none, offscreen] = layout([
			{usable, windows: [[20, 10, 10, 10], [600, 200, 1300, 900]], height: 140},
			{usable, windows: []},
			{usable, windows: [[3000, 200, 400, 400]]},
		]);
		expect(big!.area).toEqual([600, 200, 1300, 900]);
		expect(big!.captionTop).toBe(1110);
		expect(none!.area).toEqual(usable);
		expect(offscreen!.area).toEqual(usable);
	});

	it('breaks caption text into at most two explicit lines, ending an overflow with an ellipsis', () => {
		const [short, two, long] = layout([
			{
				usable, windows: [], text: 'Pressing ⌘L', maxWidth: 620,
			},
			{
				usable, windows: [], text: 'Clearing the calculator to check the caption sits by this small window', maxWidth: 620,
			},
			{
				usable, windows: [], text: 'Clearing the calculator to check the caption sits by this small window, and then a lot more words so that it overflows', maxWidth: 620,
			},
		]);
		expect(short!.wrapped).toBe('Pressing ⌘L');
		expect(two!.wrapped.split('\n')).toHaveLength(2);
		expect(two!.wrapped.replace('\n', ' ')).toBe('Clearing the calculator to check the caption sits by this small window');
		const lines = long!.wrapped.split('\n');
		expect(lines).toHaveLength(2);
		expect(lines[1]).toMatch(/…$/);
	});
});
