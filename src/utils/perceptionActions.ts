import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mouse, Point, Button} from '@nut-tree-fork/nut-js';
import {helperCall, HelperError, pressMethod} from './perceptionHelper.js';
import {
	changedPixels, changeMinPixels, clickPoint, findInOcr, findInTree, formatTree, intersect, mergeOcrFallback, pickMatch, wantsOcrFallback,
	pressTarget, regionToLogical, thumbWidth, toScreenshotBox, type AxNode, type Match, type OcrLine, type Rect,
	menuMatches, menuName, roleMatches, type MenuCommand,
} from './perception.js';
import type {ScreenSpace} from './scaling.js';

/*
 * The image-free perception actions. Everything here reads the screen through the Swift helper
 * (Accessibility tree, Vision OCR, small captures) and answers in screenshot coordinates.
 */

export type Tree = {
	walk: number;
	app: string;
	pid: number;
	window?: {title: string; x: number; y: number; w: number; h: number};
	nodes: AxNode[];
	truncated: boolean;
	/** Why the tree may be empty, e.g. an app running as administrator on Windows. */
	note?: string;
};

const ms = (t0: number) => Math.round(performance.now() - t0);
const screenRect = (space: ScreenSpace): Rect => ({
	x: 0, y: 0, w: space.width, h: space.height,
});

/** Which app and window to read: the frontmost app's focused window unless named. */
export type Target = {app?: string | undefined; window?: string | undefined};

export async function getTree(target: Target): Promise<Tree> {
	return helperCall<Tree>('tree', {
		app: target.app, window: target.window, maxDepth: 60, maxNodes: 6000,
	});
}

export async function uiTree(target: Target, space: ScreenSpace): Promise<string> {
	const t0 = performance.now();
	const tree = await getTree(target);
	const {text, lines, omitted} = formatTree(tree.nodes, {screen: screenRect(space), scale: space.scale});
	const w = tree.window;
	const header = [
		`app ${JSON.stringify(tree.app)}`,
		w ? `window ${JSON.stringify(w.title)} ${toScreenshotBox(w, space.scale).width}x${toScreenshotBox(w, space.scale).height}` : '',
		`${lines} of ${tree.nodes.length} elements shown${omitted ? `, ${omitted} cut` : ''}${tree.truncated ? ' (walk hit its node cap)' : ''}`,
		`${ms(t0)} ms`,
		tree.note ?? '',
		'format: role "label" [value=…] [disabled] [focused] @centre_x,centre_y widthxheight (screenshot pixels)',
	].filter(Boolean).join(' | ');
	return `${header}\n${text}`;
}

/**
 * Bring an app to the front (its window titled `window`, if given) and give it the keyboard, so the
 * keys and clicks that follow go there. Errors if the system refused, rather than letting input land
 * on whatever else is in front.
 */
export async function focusApp(target: Target, space: ScreenSpace, waitSeconds = defaultFocusWaitSeconds) {
	if (!target.app) {
		throw new Error('app required for focus_app');
	}

	const t0 = performance.now();
	// An app just opened (open, then focus_app) has no window for a moment: wait for it rather than fail
	const deadline = t0 + (waitSeconds * 1000);
	// An app that is running with no window (its last one closed) won't grow one by waiting: on macOS it is
	// brought to the front after a moment, so a shortcut (Command-N) can open one
	const windowlessMs = 1000;
	type Activated = {app: string; title: string; front: boolean; window?: Rect; dialog?: string; in_front?: string; in_front_elevated?: boolean};
	let r: Activated;
	for (;;) {
		try {
			// eslint-disable-next-line no-await-in-loop
			r = await helperCall<Activated>('activate', {app: target.app, window: target.window});
			break;
		} catch (error) {
			const windowless = process.platform === 'darwin' && !target.window && error instanceof HelperError && error.code === 'no_window';
			if (windowless && performance.now() - t0 >= Math.min(windowlessMs, waitSeconds * 1000)) {
				// eslint-disable-next-line no-await-in-loop
				await promisify(execFile)('osascript', ['-e', `tell application ${JSON.stringify(target.app)} to activate`], {timeout: 5000});
				return {
					app: target.app, window: undefined, note: `${target.app} is in front but has no window open: a shortcut such as cmd+n opens one`, ms: ms(t0),
				};
			}

			if (!isMissingTarget(error) || performance.now() >= deadline) {
				throw error;
			}

			// eslint-disable-next-line no-await-in-loop
			await sleep(150);
		}
	}

	if (!r.front) {
		if (r.in_front_elevated) {
			throw new Error(`${r.app} could not be brought to the front: ${r.in_front} is in front and runs as administrator, and Windows blocks a normal process from taking focus from it or sending it input. Minimize or close that window (a person has to), or run the server as administrator.`);
		}

		throw new Error(`${r.app} ("${r.title}") could not be brought to the front${r.in_front ? ` (${r.in_front} kept it)` : ''}; click its window or taskbar button instead`);
	}

	return {
		app: r.app, window: r.title, ...(r.dialog === undefined ? {} : {dialog: `its dialog "${r.dialog}" has the focus`}), ...(r.window ? {box: (({x, y, width, height}) => [x, y, width, height])(toScreenshotBox(r.window, space.scale))} : {}), ms: ms(t0),
	};
}

/** How long focus_app waits for an app that isn't running or has no window yet. */
export const defaultFocusWaitSeconds = 5;

/** The app or window to read isn't there (yet): for wait_for that means the text isn't showing. */
const isMissingTarget = (error: unknown) => error instanceof HelperError && (error.code === 'no_app' || error.code === 'no_window');

export type FindResult = {matches: Match[]; tree: Tree; ms: number; searched: ('ax' | 'ocr')[]};

/**
 * Search the Accessibility tree, then on-screen text (OCR) over the window if AX found nothing or
 * only partial matches (an exact OCR match then ranks first, see mergeOcrFallback).
 * `ocr: false` skips the fallback, for polling loops that run OCR less often than they read the tree.
 */
/** An OCR has finished in this process, so macOS's text-recognition model is loaded. */
let ocrWarm = false;

/**
 * How long one OCR may take: normally 0.1-0.3 s, but the first in a process loads the model, and a
 * read has been seen to hang (once for the whole 120 s) as a window closed. A wait polls again instead.
 */
export function ocrTimeoutMs(polling: boolean): number {
	if (!ocrWarm) {
		return 60_000;
	}

	return polling ? 5000 : 20_000;
}

const isHelperTimeout = (error: unknown) => error instanceof Error && error.message.includes('perception helper timed out');

export async function findText(text: string, role: string | undefined, target: Target, space: ScreenSpace, ocr = true, polling = false): Promise<FindResult> {
	const t0 = performance.now();
	const screen = screenRect(space);
	const tree = await getTree(target);
	const matches = findInTree(tree.nodes, text, screen, role);
	if (!wantsOcrFallback(matches) || role || !ocr) {
		// OCR has no roles, so a role-filtered search stops at the tree
		return {
			matches, tree, ms: ms(t0), searched: ['ax'],
		};
	}

	const region = (tree.window && intersect(tree.window, screen)) ?? screen;
	const recognised = await helperCall<{lines: OcrLine[]}>('ocrfind', {...region, text}, ocrTimeoutMs(polling));
	ocrWarm = true;
	return {
		matches: mergeOcrFallback(matches, findInOcr(recognised.lines, text)), tree, ms: ms(t0), searched: ['ax', 'ocr'],
	};
}

export function describeMatch(m: Match, scale: number) {
	const box = toScreenshotBox(m.rect, scale);
	return {
		source: m.source,
		text: m.text.length > 80 ? `${m.text.slice(0, 79)}…` : m.text,
		...(m.role ? {role: m.role.replace(/^AX/, '').toLowerCase()} : {}),
		match: m.match,
		confidence: m.confidence,
		center: box.center,
		box: [box.x, box.y, box.width, box.height],
		...(m.enabled === false ? {enabled: false} : {}),
		...(m.value === undefined ? {} : {value: m.value.length > 300 ? `${m.value.slice(0, 299)}…` : m.value}),
	};
}

const candidateLine = (scale: number) => (m: Match, i: number) => {
	const d = describeMatch(m, scale);
	return `  [${i}] ${d.source} ${d.role ?? 'text'} ${JSON.stringify(d.text)} at (${d.center.join(', ')})`;
};

export async function find(text: string, role: string | undefined, target: Target, space: ScreenSpace) {
	const t0 = performance.now();
	const r = await findText(text, role, target, space);
	// Nothing named exactly in the window: the app's menu commands may have it
	const menu = wantsMenus(r.matches, role) ? await menuCommands(r.tree.pid, text, false) : [];
	return {
		matches: r.matches.slice(0, 20).map((m) => describeMatch(m, space.scale)),
		...(r.matches.length > 20 ? {more: r.matches.length - 20} : {}),
		...(menu.length > 0
			? {
				menu: menu.slice(0, 5).map((c) => ({command: menuName(c), ...(c.key ? {key: c.key} : {}), ...(c.en ? {} : {enabled: false})})),
				menu_note: 'Commands of the app\'s menu bar, not on screen: click_text with one\'s exact name presses it without opening the menu (or press its key).',
			}
			: {}),
		searched: menu.length > 0 ? [...r.searched, 'menu'] : r.searched,
		app: r.tree.app,
		ms: ms(t0),
	};
}

/** Menu commands are looked up on macOS when the window has nothing named exactly, and the role (if any) allows a menu item. */
function wantsMenus(matches: Match[], role: string | undefined): boolean {
	return process.platform === 'darwin' && !matches.some((m) => m.match === 'exact') && (!role || roleMatches({role: 'AXMenuItem'}, role));
}

type Menus = {walk: number; app: string; pid: number; complete: boolean; commands: MenuCommand[]};

/** The app's menu commands that `text` names (exactly, with `exactOnly`), with the walk to press them by. Empty if the menu bar can't be read. */
async function menuCommands(pid: number, text: string, exactOnly: boolean): Promise<(ReturnType<typeof menuMatches>[number] & {walk: number; complete: boolean})[]> {
	try {
		const menus = await helperCall<Menus>('menus', {pid}, 5000);
		return menuMatches(menus.commands, text, exactOnly).map((c) => ({...c, walk: menus.walk, complete: menus.complete}));
	} catch {
		return [];
	}
}

/**
 * The one menu command `text` names exactly, to press instead of clicking: undefined when none does.
 * Throws when the name is a menu command that can't be pressed (disabled, or several of that name), so
 * the caller can say why instead of "not found".
 */
async function menuCommandToPress(pid: number, text: string) {
	const hits = await menuCommands(pid, text, true);
	if (hits.length === 0) {
		return undefined;
	}

	const enabled = hits.filter((c) => c.en);
	if (enabled.length === 0) {
		throw new Error(`"${text}" is the menu command ${hits.map((c) => menuName(c)).join(', ')}, but it is disabled right now`);
	}

	// An item and its Option-key alternate ("Empty Trash…" / "Empty Trash") read as one command; the first is the one shown
	const distinct = [...new Map(enabled.map((c) => [menuName({path: c.path, title: c.title.replace(/(…|\.\.\.)$/, '')}).toLowerCase(), c])).values()];
	if (distinct.length > 1) {
		throw new Error(`"${text}" names ${distinct.length} menu commands: ${distinct.map((c) => `"${menuName(c)}"`).join(', ')}. Pass the one meant, e.g. "${menuName(distinct[0]!)}"`);
	}

	// A menu bar read only in part could hide a second command of the same name
	return distinct[0]!.complete ? distinct[0]! : undefined;
}

export type ClickButton = 'left' | 'right' | 'middle' | 'double';

/**
 * Find text and click it, with the real mouse at the match's centre: the same input a person (or
 * left_click) gives, so hover, focus and app-specific click handling all behave normally.
 *
 * Accessibility reports elements even when something covers them (Chrome's help bubbles, a dialog,
 * another window), and a blind click would land on the cover. So for an AX match the click point is
 * hit-tested first. If it is covered, a pressable element (button, link, checkbox, menu item…) is
 * pressed through AXPress (UI Automation's Invoke on Windows) instead, which doesn't depend on what's
 * on top; anything else is an error
 * naming the cover. OCR matches need no check: OCR only sees what is on top.
 */
/** Called just before click_text acts, with where (logical points) and how; the overlay glides there. */
export type BeforeClick = (target: {x: number; y: number; rect: Rect; method: 'mouse' | typeof pressMethod}) => Promise<void>;

export async function clickText(
	opts: Target & {
		text: string; role?: string | undefined; button?: ClickButton | undefined; index?: number | undefined; offset?: [number, number] | undefined;
	},
	space: ScreenSpace,
	beforeClick?: BeforeClick,
) {
	const t0 = performance.now();
	const r = await findText(opts.text, opts.role, opts, space);
	const button = opts.button ?? 'left';
	// Not named exactly in the window: a command of a closed menu is pressed as it is, without opening the menu
	if (button === 'left' && opts.index === undefined && !opts.offset && wantsMenus(r.matches, opts.role)) {
		let command: Awaited<ReturnType<typeof menuCommandToPress>>;
		try {
			command = await menuCommandToPress(r.tree.pid, opts.text);
		} catch (error) {
			// Only worth saying when the window had nothing to click either
			if (r.matches.length === 0) {
				throw error;
			}
		}

		if (command) {
			const pressed = await helperCall<{pressed: boolean; err?: number}>('press', {walk: command.walk, i: command.i});
			if (!pressed.pressed) {
				throw new Error(`Pressing the menu command "${menuName(command)}" failed (AXError ${pressed.err})${command.key ? `; its key is ${command.key}` : ''}`);
			}

			return {
				clicked: {source: 'menu', text: menuName(command), ...(command.key ? {key: command.key} : {})}, method: 'AXPress (menu bar)', ms: ms(t0),
			};
		}
	}

	const target = pickMatch(r.matches, opts.text, opts.index, candidateLine(space.scale));
	const {x: cx, y: cy} = clickPoint(target.rect, opts.offset);
	// With an offset the click is meant to land beside the match, so there's nothing to hit-test
	if (target.source === 'ax' && target.node !== undefined && !opts.offset) {
		const hit = await helperCall<{ok: boolean; hit?: string}>('hittest', {
			walk: r.tree.walk, i: target.node, x: cx, y: cy,
		});
		// A text field showing its contents as a label on top (Safari's address field shows the page's URL
		// over it): a click on the label focuses the field, as a person's would, so that isn't covered
		const field = /^(ax)?(textfield|searchfield|combobox|textarea)$/i.test(target.role ?? '');
		if (!hit.ok && !(field && /^statictext\b/i.test(hit.hit ?? ''))) {
			const coveredBy = hit.hit ?? 'something else';
			const pressable = pressTarget(r.tree.nodes, target.node);
			if (!pressable || button !== 'left') {
				throw new Error(`"${opts.text}" is covered by ${coveredBy} at (${toScreenshotBox(target.rect, space.scale).center.join(', ')}), so a click would land on that instead${pressable ? `; only a left click can be done another way (${pressMethod})` : ''}. Close or move what covers it, or take a screenshot to look.`);
			}

			await beforeClick?.({
				x: cx, y: cy, rect: target.rect, method: pressMethod,
			});
			const pressed = await helperCall<{pressed: boolean; err?: number; why?: string}>('press', {walk: r.tree.walk, i: pressable.i});
			if (!pressed.pressed) {
				throw new Error(`"${opts.text}" is covered by ${coveredBy}, and pressing it through ${pressMethod} failed (${pressed.why ?? `AXError ${pressed.err}`}).`);
			}

			return {
				clicked: describeMatch(target, space.scale), method: pressMethod, covered_by: coveredBy, ms: ms(t0),
			};
		}
	}

	await beforeClick?.({
		x: cx, y: cy, rect: target.rect, method: 'mouse',
	});
	await mouse.setPosition(new Point(cx, cy));
	if (button === 'double') {
		await mouse.doubleClick(Button.LEFT);
	} else {
		await mouse.click({left: Button.LEFT, right: Button.RIGHT, middle: Button.MIDDLE}[button]);
	}

	return {
		clicked: describeMatch(target, space.scale), method: 'mouse', ms: ms(t0),
	};
}

const sleep = async (t: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, t);
});

type Thumb = {w: number; h: number; gray: string};

/**
 * Wait until the screen stops changing: the newest frame equals every frame of the last `quietMs`
 * (no more than a caret's blink apart), or `maxMs` passed. `grab` returns a grey thumbnail. Lets a
 * screenshot taken right after an action show where the app ended up, so no fixed wait is needed.
 */
export async function settleLoop(
	grab: () => Promise<Uint8Array>,
	{quietMs = 200, maxMs = 2000, intervalMs = 50}: {quietMs?: number; maxMs?: number; intervalMs?: number} = {},
	now: () => number = () => performance.now(),
	pause: (t: number) => Promise<void> = sleep,
): Promise<{settled: boolean; ms: number; frames: number}> {
	const t0 = now();
	let last = await grab();
	let stillSince = now();
	let frames = 1;
	while (now() - stillSince < quietMs) {
		if (now() - t0 >= maxMs) {
			return {settled: false, ms: Math.round(now() - t0), frames};
		}

		// eslint-disable-next-line no-await-in-loop
		await pause(intervalMs);
		// eslint-disable-next-line no-await-in-loop
		const cur = await grab();
		frames += 1;
		if (changedPixels(last, cur) > changeMinPixels) {
			stillSince = now();
		}

		last = cur;
	}

	return {settled: true, ms: Math.round(now() - t0), frames};
}

/** settleLoop on the whole screen, through the perception helper's thumbnails. */
export async function settleScreen(space: ScreenSpace, opts?: {quietMs?: number; maxMs?: number}) {
	const rect = screenRect(space);
	return settleLoop(async () => {
		const t = await helperCall<Thumb>('thumb', {...rect, maxw: thumbWidth(rect.w)});
		return Buffer.from(t.gray, 'base64');
	}, opts);
}

/** How long the screen must be still, and the wait have lasted, before wait_for gives up on text early. */
const giveUpStillMs = 1500;
const giveUpAfterMs = 2000;
/** An app with no window for this long isn't about to show one (one just launched usually shows it within a second or two). */
const windowlessGiveUpMs = 4000;

/** Tracks how long the screen has looked the same, one grey thumbnail per check(). */
const insetRect = (r: Rect, d: number): Rect => ({
	x: r.x + d, y: r.y + d, w: r.w - (2 * d), h: r.h - (2 * d),
});

function stillWatch(space: ScreenSpace, now: () => number = () => performance.now()) {
	const screen = screenRect(space);
	let last: Uint8Array | undefined;
	let stillSince = now();
	return {
		/** WINDOW, when known, is the one being searched: only it is watched, so music playing or a video in another window doesn't count as change. */
		async check(window?: Rect): Promise<number> {
			// Inset: a Windows 11 window's rectangle includes invisible resize borders, which show what's behind it
			const rect = (window && intersect(insetRect(window, Math.min(8, window.w / 4, window.h / 4)), screen)) ?? screen;
			try {
				const t = await helperCall<Thumb>('thumb', {...rect, maxw: thumbWidth(rect.w)});
				const cur = Buffer.from(t.gray, 'base64');
				if (!last || last.length !== cur.length || changedPixels(last, cur) > changeMinPixels) {
					stillSince = now();
				}

				last = cur;
				return now() - stillSince;
			} catch {
				// Can't tell: treat the screen as changing, so the wait runs its full timeout
				last = undefined;
				stillSince = now();
				return 0;
			}
		},
	};
}

/** Poll locally until text appears (or is gone), or the region's pixels change. Throws on timeout. */
export async function waitFor(
	opts: Target & {
		text?: string | undefined; any?: string[] | undefined; role?: string | undefined; gone?: boolean | undefined; change?: {region?: number[]} | undefined; timeout: number; patient?: boolean | undefined;
	},
	space: ScreenSpace,
) {
	const t0 = performance.now();
	const deadline = t0 + (opts.timeout * 1000);
	const interval = 100;
	let polls = 0;

	if (opts.change) {
		const rect = opts.change.region ? regionToLogical(opts.change.region, space.scale, space) : screenRect(space);
		const grab = async () => {
			const t = await helperCall<Thumb>('thumb', {...rect, maxw: thumbWidth(rect.w)});
			return Buffer.from(t.gray, 'base64');
		};

		const base = await grab();
		for (;;) {
			const left = deadline - performance.now();
			if (left <= 0) {
				break;
			}

			// eslint-disable-next-line no-await-in-loop
			await sleep(Math.min(interval, left));
			// eslint-disable-next-line no-await-in-loop
			const cur = await grab();
			polls += 1;
			const changed = changedPixels(base, cur);
			if (changed > changeMinPixels) {
				return {
					met: 'changed', elapsed_ms: ms(t0), polls, changed_fraction: Math.round((changed / cur.length) * 10000) / 10000,
				};
			}
		}

		throw new Error(`wait_for timed out after ${opts.timeout} s: the region did not change (${polls} checks)`);
	}

	// any: wait for whichever of several texts appears first (an expected page or an error dialog)
	const texts = opts.any ?? (opts.text ? [opts.text] : []);
	if (texts.length === 0) {
		throw new Error('wait_for needs text (optionally with gone: true), any: ["A", "B"] or change');
	}

	if (texts.length > 1 && opts.gone) {
		throw new Error('wait_for: gone works with text, not any');
	}

	// The tree is read every poll (~10-50 ms); OCR (~100-300 ms) at most every ocrEveryMs, so text
	// the tree can see is caught within about one interval. Waiting for "gone" always confirms with
	// OCR, since find only falls back to it once the tree no longer has the text.
	const ocrEveryMs = 500;
	let lastOcr = -Infinity;
	// What still matched when waiting for text to go: often a longer text containing it ("Example Domains")
	let stillShown: Match | undefined;
	// Waiting for text to appear gives up early once the screen has stopped changing and OCR has
	// looked at the still screen: a guessed label that isn't there ("More information" for "Learn
	// more") otherwise costs the whole timeout. patient: true waits it out (a slow job with a still screen).
	const still = !opts.gone && !opts.patient ? stillWatch(space) : undefined;
	const stillEveryMs = 250;
	let lastStill = -Infinity;
	// Since when the app has had no window at all (it runs, but its last window closed)
	let windowlessSince: number | undefined;
	// The window last searched, whose stillness counts (not the whole screen's)
	let searchedWindow: Rect | undefined;
	for (;;) {
		const useOcr = Boolean(opts.gone) || performance.now() - lastOcr >= ocrEveryMs;
		let first: Match | undefined;
		let matched: string | undefined;
		for (const text of texts) {
			let r: FindResult | undefined;
			try {
				// eslint-disable-next-line no-await-in-loop
				r = await findText(text, opts.role, opts, space, useOcr, true);
			} catch (error) {
				// An app still starting, a window not open yet (or already closed), or a read that stalled
				// (the helper restarts) is waited out: the next poll looks again
				if (!isMissingTarget(error) && !isHelperTimeout(error)) {
					throw error;
				}

				// A window that isn't there was looked at too: nothing in it to read
				lastOcr = performance.now();
				if (error instanceof HelperError && error.code === 'no_window') {
					windowlessSince ??= performance.now();
				}
			}

			if (r) {
				windowlessSince = undefined;
				searchedWindow = r.tree.window;
			}

			if (r?.searched.includes('ocr')) {
				lastOcr = performance.now();
			}

			if (r?.matches[0]) {
				first = r.matches[0];
				matched = text;
				break;
			}
		}

		polls += 1;
		stillShown = first;
		const present = first !== undefined;
		if (present !== Boolean(opts.gone)) {
			return {
				met: opts.gone ? 'gone' : 'found',
				...(opts.any && matched ? {matched} : {}),
				elapsed_ms: ms(t0),
				polls,
				...(first ? {match: describeMatch(first, space.scale)} : {}),
			};
		}

		const left = deadline - performance.now();
		if (left <= 0) {
			break;
		}

		// An app with no window shows no text, however long it's waited for: say so, rather than wait the timeout
		if (windowlessSince !== undefined && !opts.gone && !opts.patient && performance.now() - windowlessSince >= windowlessGiveUpMs) {
			throw new Error(`wait_for gave up after ${(ms(t0) / 1000).toFixed(1)} s: ${opts.app ?? 'the app'} has no open window, so ${texts.map((t) => `"${t}"`).join(' or ')} can't appear in it. Open one first (a shortcut such as cmd+n) (${polls} checks)`);
		}

		// The still check costs a thumbnail (~100 ms), so it runs every stillEveryMs, not every poll
		let stillMs = 0;
		if (still && performance.now() - lastStill >= stillEveryMs) {
			lastStill = performance.now();
			// eslint-disable-next-line no-await-in-loop
			stillMs = await still.check(searchedWindow);
		}

		const stillFrom = performance.now() - stillMs;
		if (stillMs >= giveUpStillMs && performance.now() - t0 >= giveUpAfterMs && lastOcr >= stillFrom) {
			throw new Error(`wait_for gave up after ${(ms(t0) / 1000).toFixed(1)} s: ${texts.map((t) => `"${t}"`).join(' or ')} isn't on screen, and the screen hasn't changed for ${(stillMs / 1000).toFixed(1)} s, so it probably won't appear: check what the window shows instead (patient: true waits the full timeout) (${polls} checks)`);
		}

		// eslint-disable-next-line no-await-in-loop
		await sleep(Math.min(interval, left));
	}

	const what = opts.gone && stillShown
		? `is still showing: it matches ${stillShown.role ? `${stillShown.role.replace(/^AX/, '').toLowerCase()} ` : ''}"${stillShown.text.length > 80 ? `${stillShown.text.slice(0, 79)}…` : stillShown.text}"${stillShown.match === 'exact' ? '' : ` (a ${stillShown.match} match: wait for a more specific text, or use role)`}`
		: (opts.gone ? 'is still showing' : 'never appeared');
	throw new Error(`wait_for timed out after ${opts.timeout} s: ${texts.map((t) => `"${t}"`).join(' or ')} ${what} (${polls} checks)`);
}

export async function pixel(logical: [number, number]) {
	const t0 = performance.now();
	const r = await helperCall<{hex: string}>('pixel', {x: logical[0], y: logical[1]});
	return {hex: r.hex, ms: ms(t0)};
}

/**
 * Refuse input while macOS shows a password, permission, Gatekeeper or log-in prompt: those are a
 * person's to answer, and a click or keystroke meant for the app behind could land on one instead.
 * About 5 ms. COMPUTER_USE_MCP_SYSTEM_PROMPTS=allow turns the check off; elsewhere than macOS, or when the
 * helper can't run, nothing is checked.
 */
export async function assertNoSystemPrompt(action: string): Promise<void> {
	if (process.platform !== 'darwin' || process.env.COMPUTER_USE_MCP_SYSTEM_PROMPTS?.trim().toLowerCase() === 'allow') {
		return;
	}

	let shown: string | undefined;
	try {
		// The helper answers in order, so a slow tree read ahead of this (a prompt's own takes seconds) makes it wait
		shown = (await helperCall<{prompt?: string}>('sysprompt', {}, 15_000)).prompt;
	} catch (error) {
		// A helper that can't run checks nothing; one that didn't answer in time may be hiding a prompt
		if (isHelperTimeout(error)) {
			throw new Error(`${action} refused: could not check whether macOS is showing a password or permission prompt (the perception helper did not answer). Try again.`);
		}

		return;
	}

	if (shown) {
		throw new Error(`${action} refused: macOS is showing a password or permission prompt (${shown}). Those are for a person to answer, so nothing is clicked or typed while one is up. Ask the user to answer it, then carry on.`);
	}
}
