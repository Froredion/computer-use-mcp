// run_subgoal: the small action policy's executor (docs/action-policy-plan.md, phase 5).
//
// Claude passes subgoals as {target, value}: "set Country to Germany", "tick 1099 contractor",
// "press Save vendor". For each one the policy grounds the target among the window's labelled
// controls (a scorer over the accessibility tree), acts according to the control's role, reads the
// control back to verify, and hands back to Claude at the first step it isn't sure of: no good match,
// a close second, a risky button, or a value that didn't stick. The scorer is the swappable part; it
// starts as text matching and can be replaced by a trained one.
import type {AxNode} from './perception.js';

export type Subgoal = {
	/** The control's label as shown ("Billing email", "Save vendor"), or for radios the group's label. */
	target: string;
	/** Text for a field, an option for a dropdown or radio group, true/false for a checkbox; none to press. */
	value?: string | boolean | undefined;
	/** Allow a button that looks risky (delete, send, pay…); otherwise those hand back to Claude. */
	risky_ok?: boolean | undefined;
};

export type Kind = 'text' | 'choice' | 'radiogroup' | 'radio' | 'checkbox' | 'press';

export type Candidate = {node: AxNode; kind: Kind; label: string};

export type Scored = Candidate & {score: number};

/** Roles from the macOS helper; the Windows helper maps UI Automation control types onto the same names. */
const kindOfRole: Record<string, Kind> = {
	AXTextField: 'text',
	AXTextArea: 'text',
	AXSearchField: 'text',
	AXSecureTextField: 'text',
	AXPopUpButton: 'choice',
	AXComboBox: 'choice',
	AXRadioGroup: 'radiogroup',
	AXRadioButton: 'radio',
	AXCheckBox: 'checkbox',
	AXSwitch: 'checkbox',
	AXButton: 'press',
	AXLink: 'press',
	AXMenuButton: 'press',
	AXMenuItem: 'press',
	AXTab: 'press',
};

/** Below this score a match isn't trusted; closer than this margin to the runner-up is ambiguous. */
export const minScore = 0.5;
export const minMargin = 0.15;

export const riskyWords = /\b(delete|remove|send|pay|purchase|buy|order now|discard|erase|transfer|sign out|log out|quit|close|uninstall|submit payment)\b/i;

export const norm = (s: string) => s.toLowerCase().replace(/[….:*]+$/u, '').replace(/[‘’]/gu, '\'').replace(/\s+/gu, ' ').trim();

const words = (s: string) => new Set(norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean));

/** How well a label matches the asked-for target, 0..1: exact beats prefix beats contained beats shared words. */
export function matchScore(target: string, label: string): number {
	const t = norm(target);
	const l = norm(label);
	if (!t || !l) {
		return 0;
	}

	if (t === l) {
		return 1;
	}

	if (l.startsWith(t) || t.startsWith(l)) {
		return (0.85 * (Math.min(t.length, l.length) / Math.max(t.length, l.length))) + 0.1;
	}

	if (l.includes(t) || t.includes(l)) {
		return (0.7 * (Math.min(t.length, l.length) / Math.max(t.length, l.length))) + 0.1;
	}

	const a = words(t);
	const b = words(l);
	const shared = [...a].filter((w) => b.has(w)).length;
	return shared === 0 ? 0 : 0.6 * (shared / new Set([...a, ...b]).size);
}

const visible = (n: AxNode) => (n.w ?? 0) > 0 && (n.h ?? 0) > 0;

/**
 * The window's controls with their labels. A control without a title or description takes the
 * static text on its left in the same row, or just above it (a form's label column).
 */
export function candidates(nodes: AxNode[]): Candidate[] {
	const texts = nodes.filter((n) => n.role === 'AXStaticText' && n.value && visible(n));
	const labelBeside = (n: AxNode) => {
		const cy = n.y! + (n.h! / 2);
		const left = texts.filter((s) => s.x! + s.w! <= n.x! + 4 && Math.abs(s.y! + (s.h! / 2) - cy) < Math.max(12, n.h! / 2) && n.x! - (s.x! + s.w!) < 400);
		const above = texts.filter((s) => s.y! + s.h! <= n.y! + 4 && n.y! - (s.y! + s.h!) < 30 && Math.abs(s.x! - n.x!) < 40);
		const pick = [...left].sort((a, b) => (b.x! + b.w!) - (a.x! + a.w!))[0] ?? above.sort((a, b) => b.y! - a.y!)[0];
		return pick?.value;
	};

	const out: Candidate[] = [];
	for (const n of nodes) {
		const kind = kindOfRole[n.role];
		if (!kind || !n.en || !visible(n)) {
			continue;
		}

		const label = n.title || n.desc || n.ph || (kind === 'press' ? undefined : labelBeside(n));
		if (label) {
			out.push({node: n, kind, label});
		}
	}

	return out;
}

/** Which kinds can take this value. */
export function kindsFor(value: Subgoal['value']): Kind[] {
	if (typeof value === 'boolean') {
		return ['checkbox', 'radio'];
	}

	if (typeof value === 'string') {
		return ['text', 'choice', 'radiogroup'];
	}

	return ['press', 'radio', 'checkbox'];
}

/** A scorer ranks candidates for a target. Text matching for now; a trained model later. */
export type Scorer = (target: string, cands: Candidate[]) => Scored[];

export const textScorer: Scorer = (target, cands) => cands
	.map((c) => ({...c, score: matchScore(target, c.label)}))
	.sort((a, b) => b.score - a.score);

export type Grounding =
	| {ok: true; best: Scored; margin: number; ranked: Scored[]}
	| {ok: false; reason: 'not_found' | 'ambiguous' | 'cannot_set'; ranked: Scored[]};

/** Pick the control for a subgoal, or say why not. Controls that can't take the value don't compete. */
export function ground(subgoal: Subgoal, cands: Candidate[], scorer: Scorer = textScorer): Grounding {
	const fits = new Set(kindsFor(subgoal.value));
	const ranked = scorer(subgoal.target, cands.filter((c) => fits.has(c.kind)));
	const [best, second] = ranked;
	if (!best || best.score < minScore) {
		const anyKind = scorer(subgoal.target, cands);
		return anyKind[0] && anyKind[0].score >= minScore
			? {ok: false, reason: 'cannot_set', ranked: anyKind.slice(0, 5)}
			: {ok: false, reason: 'not_found', ranked: ranked.slice(0, 5)};
	}

	// Two controls with the same label are ambiguous whatever the scores
	const margin = second ? best.score - second.score : best.score;
	if (second && (margin < minMargin || norm(second.label) === norm(best.label))) {
		return {ok: false, reason: 'ambiguous', ranked: ranked.slice(0, 5)};
	}

	return {
		ok: true, best, margin: Math.round(margin * 100) / 100, ranked: ranked.slice(0, 5),
	};
}

/** The radio in a group whose label matches the value. */
export function radioIn(group: AxNode, value: string, nodes: AxNode[], cands: Candidate[]): Scored | undefined {
	const inside = (n: AxNode) => {
		let parent = n.p;
		while (parent >= 0) {
			if (parent === group.i) {
				return true;
			}

			parent = nodes[parent]?.p ?? -1;
		}

		return false;
	};

	const radios = cands.filter((c) => c.kind === 'radio' && inside(c.node));
	const [best, second] = textScorer(value, radios);
	if (!best || best.score < minScore || (second && best.score - second.score < minMargin)) {
		return undefined;
	}

	return best;
}

/** Whether the control now shows what the subgoal asked for. undefined: the control doesn't say. */
export function shows(node: AxNode | undefined, kind: Kind, value: Subgoal['value']): boolean | undefined {
	if (!node) {
		return false;
	}

	switch (kind) {
		case 'text':
		case 'choice': {
			if (node.role === 'AXSecureTextField') {
				return undefined;
			}

			return norm(node.value ?? '') === norm(String(value ?? ''));
		}

		case 'checkbox':
		case 'radio': {
			if (node.value !== '0' && node.value !== '1') {
				return undefined;
			}

			// A radio picked from its group by name should end up selected
			return (node.value === '1') === (typeof value === 'boolean' ? value : true);
		}

		case 'radiogroup':
		case 'press':
			return undefined;
	}
}

export type SubgoalDeps = {
	platform: NodeJS.Platform;
	scorer?: Scorer;
	/** How long to wait for a control to show its new value. */
	verifyMs?: number;
	/** How long to keep looking for a control that isn't there yet before handing back. */
	appearMs?: number;
	tree(): Promise<AxNode[]>;
	/** Click the centre of a node (logical points). */
	click(node: AxNode, subgoal: Subgoal): Promise<void>;
	key(text: string, subgoal: Subgoal): Promise<void>;
	type(text: string, subgoal: Subgoal): Promise<void>;
	sleep(ms: number): Promise<void>;
	now(): number;
};

export type DoneStep = {
	target: string; label: string; role: string; kind: Kind; score: number; margin: number; verified: boolean | undefined; ms: number;
};

export type Escalation = {
	index: number;
	target: string;
	reason: 'not_found' | 'ambiguous' | 'cannot_set' | 'risky' | 'not_verified' | 'no_option';
	detail: string;
	candidates: {label: string; role: string; value?: string | undefined; score: number; node: AxNode}[];
};

export type SubgoalResult = {ok: boolean; done: DoneStep[]; escalated?: Escalation; elapsed_ms: number};

const brief = (s: Scored) => ({
	label: s.label, role: s.node.role, value: s.node.value, score: Math.round(s.score * 100) / 100, node: s.node,
});

/** Run subgoals in order; stop and hand back at the first one the policy isn't sure of. */
export async function runSubgoals(subgoals: Subgoal[], deps: SubgoalDeps): Promise<SubgoalResult> {
	const t0 = deps.now();
	const done: DoneStep[] = [];
	const selectAll = deps.platform === 'darwin' ? 'cmd+a' : 'ctrl+a';
	const verifyMs = deps.verifyMs ?? 1500;
	const appearMs = deps.appearMs ?? 1500;
	const escalate = (index: number, reason: Escalation['reason'], detail: string, ranked: Scored[]): SubgoalResult => ({
		ok: false,
		done,
		escalated: {
			index, target: subgoals[index]!.target, reason, detail, candidates: ranked.slice(0, 5).map(brief),
		},
		elapsed_ms: Math.round(deps.now() - t0),
	});

	let nodes = await deps.tree();
	// Some apps (Safari) fill in a web page's tree only once it's first asked for
	if (candidates(nodes).length < 3) {
		await deps.sleep(300);
		nodes = await deps.tree();
	}

	for (const [index, subgoal] of subgoals.entries()) {
		const s0 = deps.now();
		let cands = candidates(nodes);
		let g = ground(subgoal, cands, deps.scorer);
		// The control may not be there yet (a page still loading, a section opening): look again for a while
		while (!g.ok && g.reason === 'not_found' && deps.now() - s0 < appearMs) {
			// eslint-disable-next-line no-await-in-loop
			await deps.sleep(150);
			// eslint-disable-next-line no-await-in-loop
			nodes = await deps.tree();
			cands = candidates(nodes);
			g = ground(subgoal, cands, deps.scorer);
		}

		if (!g.ok) {
			const detail = {
				not_found: `no control labelled like "${subgoal.target}"`,
				ambiguous: `more than one control matches "${subgoal.target}"`,
				cannot_set: `"${subgoal.target}" can't take ${typeof subgoal.value === 'boolean' ? 'true/false' : subgoal.value === undefined ? 'a press' : 'text'}`,
			}[g.reason];
			return escalate(index, g.reason, detail, g.ranked);
		}

		let {best} = g;
		const {value} = subgoal;
		if (best.kind === 'press' && riskyWords.test(best.label) && !subgoal.risky_ok) {
			return escalate(index, 'risky', `"${best.label}" may not be undoable; press it yourself or pass risky_ok`, g.ranked);
		}

		let {kind}: {kind: Kind} = best;
		if (kind === 'radiogroup') {
			const radio = radioIn(best.node, String(value), nodes, cands);
			if (!radio) {
				return escalate(index, 'no_option', `no option "${String(value)}" in "${best.label}"`, g.ranked);
			}

			best = radio;
			kind = 'radio';
		}

		const already = shows(best.node, kind, value);
		// A text field that reads back wrong is typed once more: a keystroke can be lost while a web page's
		// field is still taking focus ("Dna Reyes" for "Dana Reyes", bench/real H2)
		let verified: boolean | undefined = kind === 'press' ? undefined : already === true;
		for (let attempt = 0; attempt < (kind === 'text' ? 2 : 1) && verified !== true; attempt++) {
			if (already !== true || kind === 'press') {
				// eslint-disable-next-line no-await-in-loop
				await act(kind, best.node, subgoal, deps, selectAll);
			}

			// Read it back: the same control (same role and label) should now show the value
			const deadline = deps.now() + verifyMs;
			for (;;) {
				// eslint-disable-next-line no-await-in-loop
				nodes = await deps.tree();
				if (kind === 'press' || verified) {
					break;
				}

				const again = candidates(nodes).find((c) => c.node.role === best.node.role && norm(c.label) === norm(best.label));
				verified = shows(again?.node, kind, value);
				if (verified !== false || deps.now() >= deadline) {
					break;
				}

				// eslint-disable-next-line no-await-in-loop
				await deps.sleep(100);
			}

			if (kind === 'press' || verified !== false) {
				break;
			}
		}

		if (verified === false) {
			const again = candidates(nodes).find((c) => c.node.role === best.node.role && norm(c.label) === norm(best.label));
			return escalate(index, 'not_verified', `"${best.label}" shows ${JSON.stringify(again?.node.value ?? null)} after setting it to ${JSON.stringify(value)}`, g.ranked);
		}

		done.push({
			target: subgoal.target, label: best.label, role: best.node.role, kind, score: Math.round(best.score * 100) / 100, margin: g.margin, verified, ms: Math.round(deps.now() - s0),
		});
	}

	return {ok: true, done, elapsed_ms: Math.round(deps.now() - t0)};
}

async function act(kind: Kind, node: AxNode, subgoal: Subgoal, deps: SubgoalDeps, selectAll: string): Promise<void> {
	const {value} = subgoal;
	switch (kind) {
		case 'text': {
			await deps.click(node, subgoal);
			// A moment for the field to take focus before keys go to it
			await deps.sleep(50);
			await deps.key(selectAll, subgoal);
			const text = String(value ?? '');
			await (text ? deps.type(text, subgoal) : deps.key('Delete', subgoal));
			return;
		}

		case 'choice': {
			// Open the list, type the option's name to select it, and close it on that option
			await deps.click(node, subgoal);
			await deps.sleep(250);
			await deps.type(String(value ?? ''), subgoal);
			await deps.key('Return', subgoal);
			return;
		}

		case 'radio':
		case 'checkbox':
		case 'press':
		case 'radiogroup':
			// Radio, checkbox (only clicked when its state is wrong) and buttons
			await deps.click(node, subgoal);
	}
}
