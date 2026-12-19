// What an action changed, as text: the window's outline before and after, compared line by line.
// Returned with acting calls so the model sees the effect (a dialog opened, a field took its value,
// nothing happened) without spending a round trip on a screenshot. The idea follows "Hybrid Computer
// Use" (arXiv 2610.41432), whose accessibility tools report their effects as diffs.
import {formatTree, type AxNode, type Rect} from './perception.js';

export type Snapshot = {app: string; title: string | undefined; nodes: AxNode[]};

const coords = / @-?\d+,-?\d+ \d+x\d+$/u;

/** An outline line without indentation, position or focus: what identifies the element and its state. */
const signature = (line: string) => line.trim().replace(coords, '').replace(/ focused$/u, '');

/** "textfield "Email" value="x"" -> role and label, to pair a changed value. */
const identity = (sig: string) => sig.replace(/ value=".*"$/u, '').replace(/ placeholder=".*"$/u, '');

function outline(s: Snapshot, opts: {screen: Rect; scale: number}): string[] {
	return formatTree(s.nodes, {
		screen: opts.screen, scale: opts.scale, maxLines: 800, maxDepth: 40,
	}).text.split('\n').filter((l) => l && !l.startsWith('…'));
}

/** Multiset difference: lines of `a` not matched one-for-one in `b`. */
function minus(a: string[], b: string[]): string[] {
	const left = new Map<string, number>();
	for (const l of b) {
		const k = signature(l);
		left.set(k, (left.get(k) ?? 0) + 1);
	}

	const out: string[] = [];
	for (const l of a) {
		const k = signature(l);
		const n = left.get(k) ?? 0;
		if (n > 0) {
			left.set(k, n - 1);
		} else {
			out.push(l);
		}
	}

	return out;
}

/**
 * The change between two snapshots as a few lines: "+ " appeared (with where), "- " went away,
 * "~ " a value changed, and the focused element. "no change" when the outline is the same.
 */
export function describeChanges(before: Snapshot, after: Snapshot, opts: {screen: Rect; scale: number; maxLines?: number}): string {
	const maxLines = opts.maxLines ?? 25;
	const head: string[] = [];
	if (before.app !== after.app) {
		head.push(`app: ${before.app} -> ${after.app}`);
	}

	if (before.title !== after.title) {
		head.push(`window: ${JSON.stringify(before.title ?? '')} -> ${JSON.stringify(after.title ?? '')}`);
	}

	const a = outline(before, opts);
	const b = outline(after, opts);
	const added = minus(b, a).map((l) => l.trim());
	const removed = minus(a, b).map((l) => signature(l));
	const changed: string[] = [];
	// Pair a removed and an added line for the same element whose value changed
	for (let i = removed.length - 1; i >= 0; i--) {
		const id = identity(removed[i]!);
		const j = added.findIndex((l) => identity(signature(l)) === id);
		if (j >= 0) {
			const was = /value=(".*")$/u.exec(removed[i]!)?.[1] ?? '""';
			const now = /value=(".*")/u.exec(signature(added[j]!))?.[1] ?? '""';
			changed.unshift(`~ ${id}: ${was} -> ${now}`);
			added.splice(j, 1);
			removed.splice(i, 1);
		}
	}

	// Newly focused: where typing will go now
	const isFocused = (l: string) => / focused( @|$)/u.test(l);
	const focusedBefore = new Set(a.filter((l) => isFocused(l)).map((l) => identity(signature(l))));
	const focus = b.filter((l) => isFocused(l) && !focusedBefore.has(identity(signature(l)))).slice(0, 1)
		.map((l) => `focus: ${identity(signature(l.trim()))}${coords.exec(l)?.[0] ?? ''}`);

	if (head.length === 0 && added.length === 0 && removed.length === 0 && changed.length === 0 && focus.length === 0) {
		return 'no change in the window\'s outline';
	}

	// A new page or window: a count and what's there now reads better than hundreds of lines
	const lines = [...head, ...changed, ...focus, ...added.map((l) => `+ ${l}`), ...removed.map((l) => `- ${l}`)];
	if (lines.length <= maxLines) {
		return lines.join('\n');
	}

	const kept = [...head, ...changed.slice(0, 8), ...focus, ...added.slice(0, Math.max(5, maxLines - head.length - 10)).map((l) => `+ ${l}`)];
	return [...kept, `… ${added.length} added, ${removed.length} removed in all; ui_tree shows the whole window`].join('\n');
}

/**
 * Change reports are off unless COMPUTER_USE_MCP_CHANGES=1: in runs 8-9 of bench/work they cost
 * about 0.5 s per action (two tree reads) and saved no time or calls on either task.
 */
export function changesOn(): boolean {
	return process.env.COMPUTER_USE_MCP_CHANGES === '1';
}
