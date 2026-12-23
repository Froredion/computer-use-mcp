/* eslint-disable camelcase -- result fields match the tool's JSON */
// A fake screen made of placed items, for the cases that compare script forms (steps against code):
// lists whose rows can be found all at once, clicked by text or coordinate, selected and deleted
// (the rows below move up, as in a real list), fields that take typed text, and buttons that change
// other items. A case's screen gives:
//   items: [{id, text, at: [x, y], role?, hidden?, onClick?: {show?: [ids], hide?: [ids], text?: {id: newText}}}]
//   keys: {delete: 'removeSelected'}   what a key does (named in lower case)
//   reflow: N                          when a row is removed, rows below it in the same column move up N
//   tree: the window line ui_tree starts with
//   onType: {text: {show: [ids]}}       typing text containing this shows those items (an address loading a page)
// state() is what the scorer sees: the visible items' texts, field values and which items were clicked.

export function itemsScreen(screen) {
	const items = screen.items.map((i) => ({...i, at: [...i.at]}));
	const byId = new Map(items.map((i) => [i.id, i]));
	const clicked = [];
	let selected;

	const visible = () => items.filter((i) => !i.hidden);
	const match = (i) => ({
		source: 'ax', text: i.text, match: 'exact', role: i.role ?? 'statictext', center: [...i.at], box: [i.at[0] - 80, i.at[1] - 10, 160, 20],
		...(i.value === undefined ? {} : {value: i.value}),
	});
	const all = (t = '') => visible().filter((i) => i.text.toLowerCase().includes(t.toLowerCase()));
	const withRole = (list, role) => (role ? list.filter((i) => (i.role ?? 'statictext').includes(role)) : list);
	const at = ([x, y]) => visible().find((i) => Math.abs(i.at[0] - x) <= 80 && Math.abs(i.at[1] - y) <= 12);

	function click(item) {
		clicked.push(item.id);
		selected = item;
		for (const id of item.onClick?.show ?? []) {
			byId.get(id).hidden = false;
		}

		for (const id of item.onClick?.hide ?? []) {
			byId.get(id).hidden = true;
		}

		for (const [id, text] of Object.entries(item.onClick?.text ?? {})) {
			byId.get(id).text = text;
		}
	}

	function key(text) {
		const name = text.toLowerCase();
		const does = screen.keys?.[name] ?? (name === 'backspace' ? screen.keys?.delete : undefined);
		if (does === 'removeSelected' && selected && !selected.hidden && !selected.role) {
			const gone = selected;
			gone.hidden = true;
			selected = undefined;
			for (const i of items) {
				if (screen.reflow && i.at[0] === gone.at[0] && i.at[1] > gone.at[1]) {
					i.at[1] -= screen.reflow;
				}
			}
		}
	}

	function act(step) {
		switch (step.action) {
			case 'find': {
				const hits = withRole(all(step.text), step.role);
				return {
					matches: hits.slice(0, 20).map(match), searched: ['ax', 'ocr'], app: 'Google Chrome', ms: 60,
				};
			}

			case 'click_text': {
				const hits = withRole(all(step.text), step.role);
				const hit = hits[step.index ?? 0];
				if (!hit) {
					throw new Error(`No element with text "${step.text}" found (searched the Accessibility tree and on-screen text)`);
				}

				click(hit);
				return {clicked: match(hit), method: 'mouse', ms: 50};
			}

			case 'left_click':
			case 'double_click':
			case 'triple_click': {
				const hit = step.coordinate && at(step.coordinate);
				if (hit) {
					click(hit);
				}

				return {ok: true};
			}

			case 'key':
				key(step.text ?? '');
				return {ok: true};
			case 'type':
			case 'paste': {
				if (selected?.role === 'textfield') {
					selected.value = (selected.value ?? '') + step.text.replace(/\n$/, '');
				}

				// Typing an address (and Return) loads a page
				for (const [when, does] of Object.entries(screen.onType ?? {})) {
					if (step.text.includes(when)) {
						for (const id of does.show ?? []) {
							byId.get(id).hidden = false;
						}
					}
				}

				return {ok: true};
			}

			case 'wait_for': {
				const wanted = step.any ?? [step.text];
				const found = wanted.find((t) => all(t).length > 0);
				if (step.gone ? found : !found) {
					throw new Error(`wait_for timed out after ${step.timeout ?? 10} s: ${wanted.map((t) => `"${t}"`).join(' or ')} ${step.gone ? 'is still showing' : 'never appeared'}`);
				}

				return {met: step.gone ? 'gone' : 'found', ...(found ? {matched: found, match: match(all(found)[0])} : {}), elapsed_ms: 120};
			}

			case 'ui_tree':
				return [screen.tree ?? 'app "Google Chrome" | window "Untitled" 1440x900', ...visible().map((i) => `${i.role ?? 'text'} "${i.text}"${i.value === undefined ? '' : ` [value=${i.value}]`} @${i.at.join(',')} 160x20`)].join('\n');
			case 'run_subgoal': {
				// Each target found by its label: a value is set in it, otherwise it's clicked
				const done = [];
				for (const sg of step.subgoals ?? []) {
					const hit = all(sg.target)[0];
					if (!hit) {
						return {ok: false, done, failed: {target: sg.target, error: `nothing labelled "${sg.target}" found`}};
					}

					if (sg.value === undefined) {
						click(hit);
					} else {
						hit.value = String(sg.value);
					}

					done.push({target: sg.target, ...(sg.value === undefined ? {clicked: true} : {value: String(sg.value)})});
				}

				return {ok: true, done};
			}

			case 'pixel':
				return {hex: '#ffffff'};
			case 'get_cursor_position':
				return {x: 640, y: 360};
			default:
				return {ok: true};
		}
	}

	return {
		act,
		shown: (step) => all(step.text).length > 0,
		state: () => ({
			visible: visible().map((i) => i.text),
			values: Object.fromEntries(items.filter((i) => i.value !== undefined).map((i) => [i.id, i.value])),
			clicked: [...clicked],
		}),
	};
}
