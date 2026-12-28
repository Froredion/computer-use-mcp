import {describe, it, expect} from 'vitest';
import {
	changedPixels, clickPoint, findInOcr, findInTree, formatTree, intersect, matchKind, mergeOcrFallback, normalizeText, pickMatch,
	pressTarget, rankMatches, regionToLogical, roleMatches, thumbWidth, toScreenshotBox, wantsOcrFallback, withoutStrayLetters, menuMatches, menuName, type AxNode, type Match, type MenuCommand,
} from './perception.js';

const screen = {
	x: 0, y: 0, w: 1000, h: 800,
};

/** Build a tree from [parent, role, props] rows; index = row number, depth derived from parents. */
function tree(rows: [number, string, Partial<AxNode>?][]): AxNode[] {
	const nodes: AxNode[] = [];
	rows.forEach(([p, role, props], i) => {
		nodes.push({
			i, p, d: p < 0 ? 0 : nodes[p]!.d + 1, role, en: true, x: 0, y: 0, w: 10, h: 10, ...props,
		});
	});
	return nodes;
}

describe('matchKind', () => {
	it('ranks exact > prefix > contains, case- and accent-insensitively', () => {
		expect(matchKind('Save', 'save')).toBe('exact');
		expect(matchKind('Save as…', 'save as')).toBe('exact');
		expect(matchKind('Save draft', 'SAVE')).toBe('prefix');
		expect(matchKind('Autosave', 'save')).toBe('contains');
		expect(matchKind('Café', 'cafe')).toBe('exact');
		expect(matchKind('Open', 'save')).toBeUndefined();
		expect(matchKind('Open', '')).toBeUndefined();
		expect(matchKind('178,377', '178377')).toBe('exact');
		expect(matchKind('178377', '178 377')).toBe('exact');
		expect(matchKind('4,821 × 37 = 178\u202F377', '178377')).toBe('contains');
		expect(matchKind('178,378', '178377')).toBeUndefined();
		expect(matchKind('Build 178,377', 'build 178377')).toBe('exact');
		expect(matchKind('Display is 178,377', 'Display is 178377')).toBe('exact');
		expect(matchKind('Display is 178\u202F377', 'display is 178377')).toBe('exact');
		expect(matchKind('Page 1 2', 'page 12')).toBeUndefined();
		expect(matchKind('Items 1,2', 'items 12')).toBeUndefined();
		expect(matchKind('Total 1,234,567 rows', 'total 1234567')).toBe('prefix');
		expect(matchKind('Display is 178,378', 'Display is 178377')).toBeUndefined();
	});

	it('normalizes whitespace, smart quotes and trailing colons', () => {
		expect(normalizeText('  Name:  ')).toBe('name');
		expect(normalizeText('Don’t\n  save')).toBe('don\'t save');
	});
});

describe('roleMatches', () => {
	it('accepts short, AX-prefixed and spaced names, and subroles', () => {
		expect(roleMatches({role: 'AXButton'}, 'button')).toBe(true);
		expect(roleMatches({role: 'AXButton'}, 'AXButton')).toBe(true);
		expect(roleMatches({role: 'AXTextField'}, 'text field')).toBe(true);
		expect(roleMatches({role: 'AXStaticText'}, 'text')).toBe(true);
		expect(roleMatches({role: 'AXButton', sub: 'AXCloseButton'}, 'closebutton')).toBe(true);
		expect(roleMatches({role: 'AXLink'}, 'button')).toBe(false);
	});
});

describe('findInTree', () => {
	it('folds a label text into its matching button, and ranks exact first', () => {
		const nodes = tree([
			[-1, 'AXWindow', {title: 'Doc', w: 1000, h: 800}],
			[0, 'AXButton', {title: 'Save as', x: 10}],
			[0, 'AXButton', {desc: 'Save', x: 100}],
			[2, 'AXStaticText', {value: 'Save', x: 100}],
		]);
		const matches = findInTree(nodes, 'save', screen);
		expect(matches.map((m) => [m.node, m.match])).toEqual([[2, 'exact'], [1, 'prefix']]);
	});

	it('lists one element shown as two nodes with the same text and frame once, but keeps same-text elements elsewhere', () => {
		const nodes = tree([
			[-1, 'AXWindow', {w: 1000, h: 800}],
			[0, 'AXGroup'],
			[1, 'AXButton', {title: 'Close T-1041', x: 500, y: 100}],
			[0, 'AXButton', {title: 'Close T-1041', x: 500, y: 100}],
			[0, 'AXButton', {title: 'Close T-1042', x: 500, y: 130}],
		]);
		expect(findInTree(nodes, 'Close', screen).map((m) => m.text)).toEqual(['Close T-1041', 'Close T-1042']);
	});

	it('finds buttons labelled "0" and "1" but not checkboxes whose state value is "1"', () => {
		const nodes = tree([
			[-1, 'AXWindow', {w: 1000, h: 800}],
			[0, 'AXButton', {desc: '1', x: 10}],
			[0, 'AXButton', {title: '0', x: 100}],
			[0, 'AXCheckBox', {title: 'Wrap', value: '1', x: 200}],
		]);
		expect(findInTree(nodes, '1', screen).map((m) => m.node)).toEqual([1]);
		expect(findInTree(nodes, '0', screen).map((m) => m.node)).toEqual([2]);
	});

	it('drops elements without a frame, with no size or off screen', () => {
		const nodes = tree([
			[-1, 'AXWindow', {w: 1000, h: 800}],
			[0, 'AXButton', {title: 'Go', x: 2000}],
			[0, 'AXButton', {title: 'Go', w: 0}],
			[0, 'AXButton', {title: 'Go', x: undefined}],
			[0, 'AXButton', {title: 'Go', x: 50}],
		]);
		expect(findInTree(nodes, 'go', screen).map((m) => m.node)).toEqual([4]);
	});

	it('filters by role', () => {
		const nodes = tree([
			[-1, 'AXWindow', {w: 1000, h: 800}],
			[0, 'AXStaticText', {value: 'Export'}],
			[0, 'AXLink', {title: 'Export', y: 50}],
		]);
		expect(findInTree(nodes, 'export', screen, 'link').map((m) => m.node)).toEqual([2]);
	});

	it('ignores boolean-looking values', () => {
		const nodes = tree([[-1, 'AXWindow', {w: 1000, h: 800}], [0, 'AXCheckBox', {value: '1'}]]);
		expect(findInTree(nodes, '1', screen)).toEqual([]);
	});
});

describe('pressTarget', () => {
	it('climbs from label text to the pressable control containing it', () => {
		const nodes = tree([
			[-1, 'AXWindow', {w: 1000, h: 800}],
			[0, 'AXButton', {w: 100, h: 30}],
			[1, 'AXGroup', {w: 100, h: 30}],
			[2, 'AXStaticText', {value: 'OK', x: 10, y: 5}],
		]);
		expect(pressTarget(nodes, 3)?.i).toBe(1);
	});

	it('returns undefined for text outside any control', () => {
		const nodes = tree([[-1, 'AXWindow', {w: 1000, h: 800}], [0, 'AXStaticText', {value: 'Hi'}]]);
		expect(pressTarget(nodes, 1)).toBeUndefined();
	});
});

describe('findInOcr', () => {
	it('uses the substring box for partial matches and the line box for exact ones', () => {
		const lines = [
			{
				text: 'Canvas Orbit 4721', conf: 0.98, x: 10, y: 20, w: 200, h: 20, mx: 150, my: 20, mw: 50, mh: 20,
			},
			{
				text: '4721', conf: 0.5, x: 10, y: 100, w: 40, h: 20, mx: 10, my: 100, mw: 40, mh: 20,
			},
		];
		const matches = findInOcr(lines, '4721');
		expect(matches[0]).toMatchObject({
			source: 'ocr', match: 'exact', rect: {x: 10, y: 100}, confidence: 0.5,
		});
		expect(matches[1]).toMatchObject({match: 'contains', rect: {x: 150, w: 50}});
	});

	it('takes a label read with its icon as a stray letter as exact, boxed by the label', () => {
		const lines = [{
			text: 'n Sign in', conf: 1, x: 100, y: 10, w: 90, h: 20, mx: 120, my: 10, mw: 70, mh: 20,
		}];
		expect(findInOcr(lines, 'Sign in')[0]).toMatchObject({match: 'exact', rect: {x: 120, w: 70}});
		// A real word next to it isn't dropped
		expect(findInOcr([{...lines[0]!, text: 'Please Sign in'}], 'Sign in')[0]).toMatchObject({match: 'contains'});
	});
});

describe('withoutStrayLetters', () => {
	it('drops one stray letter at either end, not digits or real words', () => {
		expect(withoutStrayLetters('n Sign in')).toBe('Sign in');
		expect(withoutStrayLetters('Save Q')).toBe('Save');
		expect(withoutStrayLetters('Step 2')).toBe('Step 2');
		expect(withoutStrayLetters('A')).toBe('A');
		expect(withoutStrayLetters('x Close x')).toBe('Close');
		expect(withoutStrayLetters('Sign in')).toBe('Sign in');
	});
});

const m = (over: Partial<Match>): Match => ({
	source: 'ax',
	text: 'x',
	match: 'exact',
	confidence: 1,
	rect: {
		x: 0, y: 0, w: 10, h: 10,
	},
	...over,
});

describe('pickMatch', () => {
	const describeIt = (x: Match, i: number) => `[${i}] ${x.text}`;

	it('errors listing candidates when the best matches tie', () => {
		const matches = [m({text: 'Delete', role: 'AXButton'}), m({
			text: 'Delete', role: 'AXButton', rect: {
				x: 50, y: 0, w: 10, h: 10,
			},
		})];
		expect(() => pickMatch(matches, 'Delete', undefined, describeIt)).toThrow(/ambiguous: 2 matches[^]*\[0\] Delete\n\[1\] Delete/);
		expect(pickMatch(matches, 'Delete', 1, describeIt)).toBe(matches[1]);
		expect(() => pickMatch(matches, 'Delete', 5, describeIt)).toThrow(/out of range/);
	});

	it('picks a unique best: a better match kind, or a control over plain text', () => {
		expect(pickMatch([m({match: 'exact'}), m({match: 'prefix'})], 'x', undefined, describeIt).match).toBe('exact');
		const ranked = rankMatches([m({role: 'AXStaticText'}), m({role: 'AXButton'})]);
		expect(pickMatch(ranked, 'x', undefined, describeIt).role).toBe('AXButton');
	});

	it('errors when nothing matches', () => {
		expect(() => pickMatch([], 'Nope', undefined, describeIt)).toThrow(/No element with text "Nope"/);
	});
});

describe('coordinates', () => {
	it('converts logical rects to screenshot boxes with centres', () => {
		expect(toScreenshotBox({
			x: 100, y: 50, w: 40, h: 20,
		}, 2)).toEqual({
			x: 50, y: 25, width: 20, height: 10, center: [60, 30],
		});
	});

	it('scales regions to logical points and clips them to the screen', () => {
		expect(regionToLogical([10, 10, 20, 20], 2, {width: 1000, height: 800})).toEqual({
			x: 20, y: 20, w: 40, h: 40,
		});
		expect(regionToLogical([450, 390, 100, 100], 2, {width: 1000, height: 800})).toEqual({
			x: 900, y: 780, w: 100, h: 20,
		});
		expect(() => regionToLogical([600, 0, 10, 10], 2, {width: 1000, height: 800})).toThrow(/outside the screenshot bounds of 500x400/);
		expect(() => regionToLogical([1, 2, 3], 2, {width: 1000, height: 800})).toThrow(/region must be/);
	});

	it('intersects rects', () => {
		expect(intersect({
			x: 0, y: 0, w: 10, h: 10,
		}, {
			x: 5, y: 5, w: 10, h: 10,
		})).toEqual({
			x: 5, y: 5, w: 5, h: 5,
		});
		expect(intersect({
			x: 0, y: 0, w: 10, h: 10,
		}, {
			x: 20, y: 0, w: 5, h: 5,
		})).toBeUndefined();
	});
});

describe('formatTree', () => {
	const nodes = tree([
		[-1, 'AXWindow', {
			title: 'Editor', w: 1000, h: 800, sub: 'AXStandardWindow',
		}],
		[0, 'AXGroup', {w: 1000, h: 800}],
		[1, 'AXGroup', {w: 1000, h: 800}],
		[2, 'AXButton', {
			title: 'Save', x: 100, y: 100, w: 60, h: 20,
		}],
		[3, 'AXStaticText', {
			value: 'Save', x: 100, y: 100, w: 60, h: 20,
		}],
		[2, 'AXTextField', {
			desc: 'Name', value: 'Ada', foc: true, x: 100, y: 200, w: 200, h: 20,
		}],
		[2, 'AXButton', {
			title: 'Hidden', x: 5000, y: 100, w: 60, h: 20,
		}],
		[2, 'AXGroup', {w: 100, h: 100}],
		[0, 'AXScrollBar', {w: 10, h: 800}],
		[8, 'AXButton', {sub: 'AXIncrementPage', w: 10, h: 300}],
		[2, 'AXButton', {
			title: 'Off', en: false, x: 300, y: 100, w: 60, h: 20,
		}],
	]);

	it('collapses unlabelled groups, drops repeated labels, off-screen nodes and scroll bars', () => {
		const {text, lines} = formatTree(nodes, {screen, scale: 2});
		expect(text).toBe([
			'window "Editor" @250,200 500x400',
			'  button "Save" @65,55 30x10',
			'  textfield "Name" value="Ada" focused @100,105 100x10',
			'  button "Off" disabled @165,55 30x10',
		].join('\n'));
		expect(lines).toBe(4);
	});

	it('caps the number of lines and says how many were cut', () => {
		const {text, omitted} = formatTree(nodes, {screen, scale: 2, maxLines: 2});
		expect(omitted).toBe(2);
		expect(text.split('\n').at(-1)).toBe('… 2 more element(s) not shown');
	});

	it('truncates long labels', () => {
		const long = tree([[-1, 'AXWindow', {w: 1000, h: 800}], [0, 'AXStaticText', {value: 'a'.repeat(100)}]]);
		expect(formatTree(long, {screen, scale: 1, maxText: 10}).text).toContain('text "aaaaaaaaa…"');
	});
});

describe('change detection', () => {
	it('counts pixels that changed by more than the threshold', () => {
		const a = new Uint8Array([0, 100, 200, 255]);
		const b = new Uint8Array([10, 150, 200, 0]);
		expect(changedPixels(a, b)).toBe(2);
		expect(changedPixels(a, new Uint8Array(3))).toBe(4);
	});

	it('sizes thumbnails at about one pixel per two points, within limits', () => {
		expect(thumbWidth(1000)).toBe(500);
		expect(thumbWidth(10)).toBe(16);
		expect(thumbWidth(6000)).toBe(1280);
	});
});

describe('OCR fallback after a tree search', () => {
	// Freeform: a board's context menu isn't in the window's tree, so "Delete" matched only the
	// sidebar's "Recently Deleted" and click_text clicked that instead of the menu item.
	const sidebar = m({text: 'Recently Deleted', match: 'contains', role: 'AXStaticText'});
	const menuItem = m({
		source: 'ocr', text: 'Delete', match: 'exact', confidence: 1,
	});
	const ocrSidebar = m({
		source: 'ocr', text: 'Recently Deleted', match: 'contains', confidence: 1,
	});

	it('runs OCR when the tree has no exact match', () => {
		expect(wantsOcrFallback([])).toBe(true);
		expect(wantsOcrFallback([sidebar])).toBe(true);
		expect(wantsOcrFallback([sidebar, m({text: 'Delete', match: 'exact'})])).toBe(false);
	});

	it('ranks an exact OCR match ahead of partial tree matches, so click_text picks it', () => {
		const merged = mergeOcrFallback([sidebar], [ocrSidebar, menuItem]);
		expect(merged).toEqual([menuItem, sidebar]);
		expect(pickMatch(merged, 'Delete', undefined, () => '')).toBe(menuItem);
	});

	it('keeps the tree matches when OCR has nothing better, and OCR alone when the tree had none', () => {
		expect(mergeOcrFallback([sidebar], [ocrSidebar])).toEqual([sidebar]);
		expect(mergeOcrFallback([], [ocrSidebar])).toEqual([ocrSidebar]);
	});
});

describe('clickPoint', () => {
	// Roblox Studio's ribbon: clicking the "Part" caption does nothing; the icon above it inserts a Part
	it('clicks the centre, or beside it by an offset', () => {
		const caption = {
			x: 100, y: 200, w: 24, h: 12,
		};
		expect(clickPoint(caption)).toEqual({x: 112, y: 206});
		expect(clickPoint(caption, [0, -16])).toEqual({x: 112, y: 190});
	});
});

describe('menuMatches', () => {
	const commands: MenuCommand[] = [
		{
			i: 0, path: ['File'], title: 'Export as PDF…', en: true, key: 'cmd+e',
		},
		{
			i: 1, path: ['File'], title: 'Close', en: true,
		},
		{
			i: 2, path: ['Window'], title: 'Close', en: false,
		},
		{
			i: 3, path: ['Format', 'Font'], title: 'Show Fonts', en: true,
		},
		{
			i: 4, path: ['File'], title: 'Export…', en: true,
		},
	];

	it('finds a command by its title, ellipsis and case aside', () => {
		expect(menuMatches(commands, 'export as pdf', true).map((c) => c.i)).toEqual([0]);
	});

	it('takes the menus that lead to it, with › or >', () => {
		expect(menuMatches(commands, 'Window › Close', true).map((c) => c.i)).toEqual([2]);
		expect(menuMatches(commands, 'file > close', true).map((c) => c.i)).toEqual([1]);
		expect(menuMatches(commands, 'Font > Show Fonts', true).map((c) => c.i)).toEqual([3]);
		expect(menuMatches(commands, 'Edit > Close', true)).toEqual([]);
	});

	it('puts enabled commands first among the same name', () => {
		expect(menuMatches(commands, 'Close', true).map((c) => c.i)).toEqual([1, 2]);
	});

	it('keeps loose matches out unless asked for, exact first', () => {
		expect(menuMatches(commands, 'Export', true).map((c) => c.i)).toEqual([4]);
		expect(menuMatches(commands, 'Export', false).map((c) => c.i)).toEqual([4, 0]);
		expect(menuMatches(commands, 'PDF', true)).toEqual([]);
	});

	it('names a command the way a person would', () => {
		expect(menuName(commands[3]!)).toBe('Format › Font › Show Fonts');
	});
});
