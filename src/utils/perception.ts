/*
 * Pure logic for the image-free perception actions (ui_tree, find, click_text, wait_for): ranking
 * text matches, pruning and printing the Accessibility tree, converting between the helper's
 * logical points and screenshot space, and comparing thumbnails. No I/O, so it's unit-tested.
 */

/** One Accessibility element as the Swift helper reports it. Frames are global logical points. */
export type AxNode = {
	i: number;
	/** Parent index, -1 for the window. */
	p: number;
	d: number;
	role: string;
	sub?: string;
	title?: string;
	desc?: string;
	value?: string;
	/** Placeholder text */
	ph?: string;
	en: boolean;
	foc?: boolean;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
};

/** One line of text recognised by Vision. `m*` is the box of the searched-for substring, if any. */
export type OcrLine = {
	text: string;
	conf: number;
	x: number;
	y: number;
	w: number;
	h: number;
	mx?: number;
	my?: number;
	mw?: number;
	mh?: number;
};

export type Rect = {x: number; y: number; w: number; h: number};
export type MatchKind = 'exact' | 'prefix' | 'contains';

export type Match = {
	source: 'ax' | 'ocr';
	/** The element's or line's text that matched. */
	text: string;
	match: MatchKind;
	/** 1 for Accessibility matches; Vision's confidence for OCR. */
	confidence: number;
	/** Bounding box in logical points (converted to screenshot space for output). */
	rect: Rect;
	role?: string;
	enabled?: boolean;
	/** The element's value when it isn't the text that matched, e.g. a text field's contents or a URL. */
	value?: string;
	/** Index into the helper's walk, for AXPress. */
	node?: number;
};

const matchRank: Record<MatchKind, number> = {exact: 3, prefix: 2, contains: 1};

/** Lowercase, fold diacritics and collapse whitespace; drop trailing ellipses/colons that UIs add to labels. */
export function normalizeText(s: string): string {
	return s
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[‘’]/g, '\'')
		.replace(/[“”]/g, '"')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/(\s*(…|\.\.\.|:))+$/, '');
}

/** How `candidate` matches `query` (case-insensitive): exact > prefix > contains, or undefined. */
export function matchKind(candidate: string, query: string): MatchKind | undefined {
	const c = normalizeText(candidate);
	const q = normalizeText(query);
	if (!q || !c) {
		return undefined;
	}

	if (c === q) {
		return 'exact';
	}

	if (c.startsWith(q)) {
		return 'prefix';
	}

	if (c.includes(q)) {
		return 'contains';
	}

	// A number matches however its digits are grouped: "178377" finds "178,377", "178 377" and back. In a phrase
	// too ("Display is 178377" finds Windows Calculator's "Display is 178,377"), but there only a separator
	// followed by three digits groups them: "page 12" shouldn't find "Page 1 2"
	if (/\d/.test(q)) {
		const grouping = numberQuery.test(q) ? digitGrouping : phraseDigitGrouping;
		const strip = (x: string) => x.replace(grouping, '');
		const cn = strip(c);
		const qn = strip(q);
		if (cn === qn) {
			return 'exact';
		}

		if (cn.startsWith(qn)) {
			return 'prefix';
		}

		return cn.includes(qn) ? 'contains' : undefined;
	}

	return undefined;
}

/** A query that's only a number (digits with grouping, decimal point or sign), and the separators that group digits (in a phrase, only before a group of three). */
const numberQuery = /^[-+]?[\d\s,.'\u00A0\u202F]+$/;
const phraseDigitGrouping = /(?<=\d)[,\s'\u00A0\u202F](?=\d{3}(?!\d))/g;
const digitGrouping = /(?<=\d)[,\s'\u00A0\u202F](?=\d)/g;

/** "AXButton" -> "button", "AXStaticText" -> "statictext". */
export function shortRole(role: string): string {
	return role.replace(/^AX/, '').toLowerCase();
}

/** Accepts "button", "AXButton", "Text Field", "text_field" for AXTextField, etc. */
export function roleMatches(node: Pick<AxNode, 'role' | 'sub'>, role: string): boolean {
	const want = role.replace(/^AX/i, '').replace(/[\s_-]/g, '').toLowerCase();
	const aliases: Record<string, string> = {
		text: 'statictext', input: 'textfield', field: 'textfield', tab: 'radiobutton',
	};
	const target = aliases[want] ?? want;
	return shortRole(node.role) === target || (node.sub !== undefined && shortRole(node.sub) === target);
}

/** Roles a person would click on; preferred over plain text when ranking, and the ones AXPress targets. */
const pressableRoles = new Set([
	'AXButton',
	'AXLink',
	'AXCheckBox',
	'AXRadioButton',
	'AXMenuItem',
	'AXMenuBarItem',
	'AXMenuButton',
	'AXPopUpButton',
	'AXDisclosureTriangle',
	'AXTab',
	'AXCell',
	'AXRow',
	'AXIncrementor',
	'AXComboBox',
	'AXTextField',
	'AXTextArea',
	'AXSearchField',
	'AXSlider',
	'AXColorWell',
	'AXDockItem',
]);

/** Roles where AXPress means "click": checked before choosing AXPress over a mouse click. */
const axPressRoles = new Set([
	'AXButton',
	'AXLink',
	'AXCheckBox',
	'AXRadioButton',
	'AXMenuItem',
	'AXMenuBarItem',
	'AXMenuButton',
	'AXPopUpButton',
	'AXDisclosureTriangle',
	'AXTab',
]);

export function isPressable(role: string | undefined): boolean {
	return role !== undefined && axPressRoles.has(role);
}

function isInteractive(role: string | undefined): boolean {
	return role !== undefined && pressableRoles.has(role);
}

function nodeRect(n: AxNode): Rect | undefined {
	if (n.x === undefined || n.y === undefined || n.w === undefined || n.h === undefined) {
		return undefined;
	}

	return {
		x: n.x, y: n.y, w: n.w, h: n.h,
	};
}

/** The texts a node can be found by, most specific first. */
function nodeTexts(n: AxNode): string[] {
	// A value of "0"/"1" is usually a checkbox or toggle state, not text anyone would search for; but
	// a title or description of "0"/"1" is a real label (Calculator's digit buttons), so keep those.
	const value = n.value === '0' || n.value === '1' ? undefined : n.value;
	return [n.title, n.desc, value, n.ph].filter((t): t is string => t !== undefined && t.trim() !== '');
}

function centreInside(r: Rect, bounds: Rect): boolean {
	const cx = r.x + (r.w / 2);
	const cy = r.y + (r.h / 2);
	return cx >= bounds.x && cx < bounds.x + bounds.w && cy >= bounds.y && cy < bounds.y + bounds.h;
}

/**
 * Rank matches: better match kind, then interactive elements over plain text, then shorter text
 * (the label rather than a paragraph that mentions it), then reading order (top to bottom, left to right).
 */
export function rankMatches(matches: Match[]): Match[] {
	return [...matches].sort((a, b) => (matchRank[b.match] - matchRank[a.match])
		|| (Number(isInteractive(b.role)) - Number(isInteractive(a.role)))
		|| (a.text.length - b.text.length)
		|| (Math.round(a.rect.y / 8) - Math.round(b.rect.y / 8))
		|| (a.rect.x - b.rect.x));
}

/**
 * Where click_text clicks: the match's centre, moved by `offset` (logical points) if given, for a
 * control beside its label, e.g. a toolbar icon above a caption that isn't itself clickable.
 */
export function clickPoint(rect: Rect, offset?: [number, number]): {x: number; y: number} {
	return {
		x: Math.round(rect.x + (rect.w / 2) + (offset?.[0] ?? 0)),
		y: Math.round(rect.y + (rect.h / 2) + (offset?.[1] ?? 0)),
	};
}

/** Whether a tree search should also try OCR: when it found nothing, or only partial matches. */
export function wantsOcrFallback(ax: Match[]): boolean {
	return !ax.some((m) => m.match === 'exact');
}

/**
 * Combine a tree search with the OCR search run after it. With no tree matches, OCR's stand.
 * When the tree only had partial matches ("Delete" matching a "Recently Deleted" sidebar item), an
 * exact OCR match ranks ahead of them: an open context menu isn't in the window's tree, so its
 * "Delete" item is only visible to OCR. Partial OCR lines are dropped then, as they mostly repeat
 * what the tree already found.
 */
export function mergeOcrFallback(ax: Match[], ocr: Match[]): Match[] {
	if (ax.length === 0) {
		return ocr;
	}

	const exact = ocr.filter((m) => m.match === 'exact');
	return exact.length > 0 ? rankMatches([...exact, ...ax]) : ax;
}

/**
 * Find `query` among Accessibility nodes. Only elements with a frame whose centre is on `screen`
 * count, since those are the ones that can be clicked. A text child that just repeats the label of
 * a matching ancestor (Chrome's button > static text, a link's text) is folded into that ancestor.
 */
export function findInTree(nodes: AxNode[], query: string, screen: Rect, role?: string): Match[] {
	const found = new Map<number, Match>();
	for (const n of nodes) {
		const rect = nodeRect(n);
		if (!rect || rect.w <= 0 || rect.h <= 0 || !centreInside(rect, screen)) {
			continue;
		}

		if (role && !roleMatches(n, role)) {
			continue;
		}

		let best: {text: string; kind: MatchKind} | undefined;
		for (const text of nodeTexts(n)) {
			const kind = matchKind(text, query);
			if (kind && (!best || matchRank[kind] > matchRank[best.kind])) {
				best = {text, kind};
			}
		}

		if (best) {
			found.set(n.i, {
				source: 'ax', text: best.text, match: best.kind, confidence: 1, rect, role: n.role, enabled: n.en, node: n.i,
				...(n.value && n.value !== best.text && nodeTexts(n).includes(n.value) ? {value: n.value} : {}),
			});
		}
	}

	// Fold a match into a matching ancestor up to 3 levels up (button > group > text)
	const byIndex = new Map(nodes.map((n) => [n.i, n]));
	for (const [i, m] of found) {
		let parent = byIndex.get(byIndex.get(i)?.p ?? -1);
		for (let hops = 0; parent && hops < 3; hops++) {
			const pm = found.get(parent.i);
			if (pm && matchRank[pm.match] >= matchRank[m.match]) {
				found.delete(i);
				break;
			}

			parent = byIndex.get(parent.p);
		}
	}

	// One element can appear as two nodes with the same text and frame (Safari's web buttons do):
	// keep the first, so a list of matches has one entry per thing on screen
	const seen = new Set<string>();
	for (const [i, m] of found) {
		const key = `${m.text}\u0000${m.role ?? ''}\u0000${m.rect.x},${m.rect.y},${m.rect.w},${m.rect.h}`;
		if (seen.has(key)) {
			found.delete(i);
		} else {
			seen.add(key);
		}
	}

	return rankMatches([...found.values()]);
}

/**
 * For a match on plain text inside a control (e.g. the label inside a Chrome button), the nearest
 * pressable ancestor within 3 levels whose frame contains the text's centre.
 */
export function pressTarget(nodes: AxNode[], index: number): AxNode | undefined {
	const byIndex = new Map(nodes.map((n) => [n.i, n]));
	const start = byIndex.get(index);
	if (!start) {
		return undefined;
	}

	const startRect = nodeRect(start);
	let n: AxNode | undefined = start;
	for (let hops = 0; n && hops <= 3; hops++) {
		const r = nodeRect(n);
		if (isPressable(n.role) && (!startRect || !r || centreInside(startRect, r))) {
			return n;
		}

		n = byIndex.get(n.p);
	}

	return undefined;
}

/**
 * A line without a single stray letter at either end: OCR reads an icon beside a label as one
 * ("n Sign in" for a button with an arrow icon, "Save Q"). Digits are kept, they are usually real.
 */
export function withoutStrayLetters(text: string): string {
	const words = text.trim().split(/\s+/);
	const stray = (w: string | undefined) => w?.length === 1 && /\p{L}/u.test(w);
	if (words.length > 1 && stray(words[0])) {
		words.shift();
	}

	if (words.length > 1 && stray(words.at(-1))) {
		words.pop();
	}

	return words.join(' ');
}

/** Find `query` in recognised lines, using the substring's own box when OCR gave one. */
export function findInOcr(lines: OcrLine[], query: string): Match[] {
	const matches: Match[] = [];
	for (const line of lines) {
		let kind = matchKind(line.text, query);
		if (!kind) {
			continue;
		}

		// A label OCR read with an icon beside it as a letter is still an exact match, boxed by the
		// substring (the line's box would include the icon)
		const iconless = kind !== 'exact' && matchKind(withoutStrayLetters(line.text), query) === 'exact';
		if (iconless) {
			kind = 'exact';
		}

		const sub = line.mx !== undefined && line.my !== undefined && line.mw !== undefined && line.mh !== undefined
			? {
				x: line.mx, y: line.my, w: line.mw, h: line.mh,
			}
			: undefined;
		matches.push({
			source: 'ocr',
			text: line.text,
			match: kind,
			confidence: Math.round(line.conf * 100) / 100,
			rect: (kind !== 'exact' || iconless) && sub && sub.w > 0
				? sub
				: {
					x: line.x, y: line.y, w: line.w, h: line.h,
				},
		});
	}

	return rankMatches(matches);
}

/**
 * Choose which match to act on: `index` if given; otherwise the single best match. Throws, listing
 * the candidates, when nothing matches or when several tie for best.
 */
export function pickMatch(matches: Match[], query: string, index: number | undefined, describe: (m: Match, i: number) => string): Match {
	if (matches.length === 0) {
		throw new Error(`No element with text "${query}" found (searched the Accessibility tree and on-screen text)`);
	}

	if (index !== undefined) {
		const m = matches[index];
		if (!m) {
			throw new Error(`index ${index} is out of range: "${query}" has ${matches.length} match(es):\n${matches.map(describe).join('\n')}`);
		}

		return m;
	}

	const [first, second] = matches;
	if (second && matchRank[second.match] === matchRank[first!.match] && isInteractive(second.role) === isInteractive(first!.role)) {
		throw new Error(`"${query}" is ambiguous: ${matches.length} matches. Pass index to choose one:\n${matches.map(describe).join('\n')}`);
	}

	return first!;
}

// --- Coordinates ---

/** A logical-point rect in screenshot space: rounded box plus its centre. */
export function toScreenshotBox(r: Rect, scale: number): {x: number; y: number; width: number; height: number; center: [number, number]} {
	const x = Math.round(r.x / scale);
	const y = Math.round(r.y / scale);
	return {
		x,
		y,
		width: Math.max(1, Math.round(r.w / scale)),
		height: Math.max(1, Math.round(r.h / scale)),
		center: [Math.round((r.x + (r.w / 2)) / scale), Math.round((r.y + (r.h / 2)) / scale)],
	};
}

/** A screenshot-space region [x, y, width, height] as a logical-point rect clipped to the screen. */
export function regionToLogical(region: readonly number[], scale: number, screen: {width: number; height: number}): Rect {
	if (region.length !== 4 || region.some((v) => !Number.isFinite(v))) {
		throw new Error('region must be [x, y, width, height] in screenshot pixels');
	}

	const [x, y, w, h] = region.map((v) => v * scale) as [number, number, number, number];
	const x0 = Math.max(0, x);
	const y0 = Math.max(0, y);
	const x1 = Math.min(screen.width, x + w);
	const y1 = Math.min(screen.height, y + h);
	if (x1 <= x0 || y1 <= y0) {
		const apiW = Math.floor(screen.width / scale);
		const apiH = Math.floor(screen.height / scale);
		throw new Error(`region [${region.join(', ')}] is outside the screenshot bounds of ${apiW}x${apiH}`);
	}

	return {
		x: x0, y: y0, w: x1 - x0, h: y1 - y0,
	};
}

/** Intersection of two rects, or undefined if they don't overlap. */
export function intersect(a: Rect, b: Rect): Rect | undefined {
	const x0 = Math.max(a.x, b.x);
	const y0 = Math.max(a.y, b.y);
	const x1 = Math.min(a.x + a.w, b.x + b.w);
	const y1 = Math.min(a.y + a.h, b.y + b.h);
	return x1 > x0 && y1 > y0
		? {
			x: x0, y: y0, w: x1 - x0, h: y1 - y0,
		}
		: undefined;
}

// --- ui_tree ---

/** Containers that carry no meaning on their own: printed only if labelled; otherwise their children are hoisted. */
const structuralRoles = new Set([
	'AXGroup',
	'AXGenericElement',
	'AXUnknown',
	'AXSplitGroup',
	'AXScrollArea',
	'AXLayoutArea',
	'AXLayoutItem',
	'AXList',
	'AXSection',
	'AXRuler',
	'AXSplitter',
	'AXMatte',
	'AXGrowArea',
	'AXValueIndicator',
	'AXScrollBar',
	'AXLandmarkMain',
	'AXLandmarkNavigation',
	'AXLandmarkBanner',
	'AXLandmarkContentInfo',
	'AXLandmarkComplementary',
	'AXLandmarkSearch',
	'AXLandmarkRegion',
	'AXLandmarkForm',
	'AXDocumentArticle',
	'AXApplicationGroup',
	'AXTable',
	'AXOutline',
	'AXColumn',
	'AXBrowser',
	'AXToolbar',
	'AXTabGroup',
	'AXRadioGroup',
	'AXImage',
	// Rows and cells usually carry their label on a text child, which is printed instead
	'AXRow',
	'AXCell',
]);

export type TreeOptions = {
	/** Logical screen rect; nodes whose centre is off it are dropped. */
	screen: Rect;
	scale: number;
	maxLines?: number;
	maxDepth?: number;
	maxText?: number;
};

function clip(s: string, max: number): string {
	const flat = s.replace(/\s+/g, ' ').trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A compact, indented outline of the window: one line per meaningful element with its role, label,
 * value, state and centre/size in screenshot space. Unlabelled containers are collapsed, invisible
 * and empty ones pruned, and text that only repeats its parent's label is dropped.
 */
export function formatTree(nodes: AxNode[], opts: TreeOptions): {text: string; lines: number; omitted: number} {
	const maxLines = opts.maxLines ?? 150;
	const maxDepth = opts.maxDepth ?? 12;
	const maxText = opts.maxText ?? 60;
	const children = new Map<number, AxNode[]>();
	for (const n of nodes) {
		if (n.p >= 0) {
			const list = children.get(n.p) ?? [];
			list.push(n);
			children.set(n.p, list);
		}
	}

	const label = (n: AxNode) => n.title ?? n.desc ?? (n.role === 'AXStaticText' || n.role === 'AXHeading' ? n.value : undefined) ?? '';

	const visible = (n: AxNode) => {
		const r = nodeRect(n);
		// Elements without a frame (e.g. some menus) can't be clicked; zero-size ones aren't shown
		return r !== undefined && r.w > 0 && r.h > 0 && centreInside(r, opts.screen);
	};

	const meaningful = (n: AxNode) => {
		if (n.foc) {
			return true;
		}

		if (structuralRoles.has(n.role)) {
			return label(n) !== '';
		}

		return isInteractive(n.role) || nodeTexts(n).length > 0 || n.role === 'AXWebArea' || n.role === 'AXWindow' || n.role === 'AXSheet' || n.role === 'AXDialog';
	};

	type Out = {node: AxNode; depth: number};
	const out: Out[] = [];
	let omitted = 0;

	const walk = (n: AxNode, depth: number, parentLabel: string | undefined) => {
		// Scroll bars and their arrow/page buttons are noise; scroll with the scroll action instead
		if (n.role === 'AXScrollBar') {
			return;
		}

		const show = meaningful(n) && (visible(n) || n.p < 0);
		const own = label(n);
		// Static text repeating its parent's label (button > text "Save") adds nothing
		const duplicate = show && n.role === 'AXStaticText' && parentLabel !== undefined
			&& normalizeText(n.value ?? n.title ?? '') === normalizeText(parentLabel);
		const printed = show && !duplicate;
		if (printed) {
			if (out.length < maxLines && depth <= maxDepth) {
				out.push({node: n, depth});
			} else {
				omitted += 1;
			}
		}

		for (const c of children.get(n.i) ?? []) {
			walk(c, printed ? depth + 1 : depth, printed ? own : parentLabel);
		}
	};

	for (const root of nodes.filter((n) => n.p < 0)) {
		walk(root, 0, undefined);
	}

	const lines = out.map(({node: n, depth}) => {
		const role = shortRole(n.role) + (n.sub && !['AXUnknown', 'AXStandardWindow'].includes(n.sub) && n.role !== 'AXStaticText' ? `:${shortRole(n.sub)}` : '');
		const parts = [role === 'statictext' ? 'text' : role];
		const own = label(n);
		if (own) {
			parts.push(JSON.stringify(clip(own, maxText)));
		}

		if (n.value !== undefined && n.value !== own && n.role !== 'AXStaticText' && n.role !== 'AXHeading') {
			parts.push(`value=${JSON.stringify(clip(n.value, maxText))}`);
		}

		if (n.ph && !n.value) {
			parts.push(`placeholder=${JSON.stringify(clip(n.ph, maxText))}`);
		}

		if (!n.en) {
			parts.push('disabled');
		}

		if (n.foc) {
			parts.push('focused');
		}

		const r = nodeRect(n);
		if (r) {
			const b = toScreenshotBox(r, opts.scale);
			parts.push(`@${b.center[0]},${b.center[1]} ${b.width}x${b.height}`);
		}

		return '  '.repeat(depth) + parts.join(' ');
	});
	if (omitted > 0) {
		lines.push(`… ${omitted} more element(s) not shown`);
	}

	return {text: lines.join('\n'), lines: out.length, omitted};
}

// --- wait_for change ---

/**
 * How many pixels' grey level differs by more than `threshold` between two thumbnails of the same
 * size. Different sizes count as every pixel changed.
 */
export function changedPixels(a: Uint8Array, b: Uint8Array, threshold = 24): number {
	if (a.length !== b.length) {
		return Math.max(a.length, b.length);
	}

	let changed = 0;
	for (let i = 0; i < a.length; i++) {
		if (Math.abs(a[i]! - b[i]!) > threshold) {
			changed += 1;
		}
	}

	return changed;
}

/**
 * Thumbnail width for change detection: about one pixel per two logical points, capped. At that
 * size a blinking text caret changes only a handful of pixels, while a word appearing changes dozens.
 */
export function thumbWidth(logicalWidth: number): number {
	return Math.max(16, Math.min(1280, Math.ceil(logicalWidth / 2)));
}

/** Changed-pixel count above which wait_for treats a region as changed (ignores a text caret's blink). */
export const changeMinPixels = 20;

// --- Menu bar commands ---

/** A command of the app's menu bar, as the helper's `menus` reads it without opening a menu. */
export type MenuCommand = {i: number; path: string[]; title: string; en: boolean; key?: string};

/** How a person names it: "File › Export as PDF…". */
export const menuName = (c: Pick<MenuCommand, 'path' | 'title'>) => [...c.path, c.title].join(' › ');

/**
 * The menu commands `query` names, best first. The query is the command's title ("Export as PDF"),
 * optionally after the menus that lead to it ("File › Export as PDF", "File > Export as PDF"). `exactOnly`
 * keeps only commands named exactly, which is all click_text acts on: a hidden command pressed on a loose
 * match would be a guess the screen can't show.
 */
export function menuMatches(commands: MenuCommand[], query: string, exactOnly: boolean): (MenuCommand & {match: MatchKind})[] {
	const parts = query.split(/\s*(?:›|>)\s*/).filter(Boolean);
	const title = parts.pop() ?? '';
	const menus = parts.map(normalizeText);
	const hits: (MenuCommand & {match: MatchKind})[] = [];
	for (const c of commands) {
		const kind = matchKind(c.title, title);
		if (!kind || (exactOnly && kind !== 'exact')) {
			continue;
		}

		// The menus named must be the ones right above the command: "Export as PDF" under "File"
		const above = c.path.slice(-menus.length).map(normalizeText);
		if (menus.length > 0 && (menus.length > c.path.length || menus.some((m, k) => m !== above[k]))) {
			continue;
		}

		hits.push({...c, match: kind});
	}

	return hits.sort((a, b) => matchRank[b.match] - matchRank[a.match] || Number(b.en) - Number(a.en));
}
