import {usedParams} from './memory.js';

/*
 * Memory for run_script code: the same {{params}} and secret redaction as step lists, on JavaScript.
 *
 * A placeholder must sit inside a string literal ('…', "…" or `…`), and its value is escaped for
 * one, so a param can never change what the code does, only the text it uses.
 */

/** A value escaped to sit inside any JavaScript string literal: '…', "…" or `…`. */
export function escapeForString(value: string): string {
	return JSON.stringify(value).slice(1, -1)
		.replaceAll('\'', '\\\'')
		.replaceAll('`', '\\`')
		.replaceAll('${', '\\${');
}

/**
 * Where the code's string literals are, as [start, end) offsets of their contents. A small scanner:
 * quotes, escapes, comments, and template literals with ${…} code inside them. Regex literals aren't
 * told apart from division; a quote inside one could be misread, which only makes a placeholder near
 * it count as outside a string (an error), never the other way round.
 */
export function stringRanges(code: string): [number, number][] {
	const ranges: [number, number][] = [];
	// Template literals we are inside, each with how many { are open in its current ${…}
	const templates: number[] = [];
	let i = 0;
	const readString = (quote: string): void => {
		const start = i;
		while (i < code.length && code[i] !== quote) {
			if (code[i] === '\\') {
				i += 1;
			} else if (quote === '`' && code[i] === '$' && code[i + 1] === '{') {
				ranges.push([start, i]);
				templates.push(0);
				i += 2;
				return;
			}

			i += 1;
		}

		ranges.push([start, i]);
		i += 1;
	};

	while (i < code.length) {
		const c = code[i]!;
		if (c === '/' && code[i + 1] === '/') {
			i = code.indexOf('\n', i);
			i = i < 0 ? code.length : i;
		} else if (c === '/' && code[i + 1] === '*') {
			i = code.indexOf('*/', i + 2);
			i = i < 0 ? code.length : i + 2;
		} else if (c === '"' || c === '\'' || c === '`') {
			i += 1;
			readString(c);
		} else if (c === '{' && templates.length > 0) {
			templates[templates.length - 1]! += 1;
			i += 1;
		} else if (c === '}' && templates.length > 0) {
			if (templates.at(-1) === 0) {
				// The end of a ${…}: back inside its template string
				templates.pop();
				i += 1;
				readString('`');
			} else {
				templates[templates.length - 1]! -= 1;
				i += 1;
			}
		} else {
			i += 1;
		}
	}

	return ranges;
}

const placeholder = /{{\s*([A-Za-z_]\w*)\s*}}/g;

/** Throw if any {{name}} in the code is outside a string literal. */
export function checkPlaceholders(code: string): void {
	const ranges = stringRanges(code);
	for (const m of code.matchAll(placeholder)) {
		const at = m.index;
		if (!ranges.some(([s, e]) => at >= s && at + m[0].length <= e)) {
			throw new Error(`{{${m[1]}}} must be inside a string ("…{{${m[1]}}}…"); for a number, use Number("{{${m[1]}}}")`);
		}
	}
}

/** Fill a code workflow's {{params}}, escaped for the strings they sit in. Throws like fillParams. */
export function fillCode(code: string, values: Record<string, string>, declared: Record<string, string> = {}): string {
	const unknown = Object.keys(values).filter((k) => !(k in declared));
	if (unknown.length > 0) {
		throw new Error(`Unknown parameter(s): ${unknown.join(', ')}. This workflow takes: ${Object.keys(declared).join(', ') || 'none'}`);
	}

	const missing = usedParams(code).filter((k) => values[k] === undefined);
	if (missing.length > 0) {
		throw new Error(`Missing parameter(s): ${missing.map((k) => `${k} (${declared[k] ?? 'no description'})`).join(', ')}`);
	}

	checkPlaceholders(code);
	return code.replace(placeholder, (_, k: string) => escapeForString(values[k]!));
}

/**
 * Code with literal values swapped for {{params}} (save_workflow's replace), only where they sit
 * inside string literals. Longer literals go first. Throws when one doesn't appear in a string.
 */
export function parameterizeCode(code: string, replace: Record<string, string>): string {
	const pairs = Object.entries(replace).filter(([literal]) => literal !== '').sort(([a], [b]) => b.length - a.length)
		.map(([literal, param]) => {
			if (!/^[A-Za-z_]\w*$/.test(param)) {
				throw new Error(`"${param}" isn't a usable param name: use letters, digits and _ (e.g. "url")`);
			}

			return [escapeForString(literal), param] as const;
		});
	const ranges = stringRanges(code);
	const inString = (at: number, length: number) => ranges.some(([s, e]) => at >= s && at + length <= e);
	const used = new Set<string>();
	let out = '';
	for (let i = 0; i < code.length;) {
		const hit = pairs.find(([literal]) => code.startsWith(literal, i) && inString(i, literal.length));
		if (hit) {
			out += `{{${hit[1]}}}`;
			used.add(hit[0]);
			i += hit[0].length;
		} else {
			out += code[i];
			i += 1;
		}
	}

	const missing = pairs.find(([literal]) => !used.has(literal));
	if (missing) {
		throw new Error(`"${missing[0]}" doesn't appear in a string in the code, so it can't become {{${missing[1]}}}`);
	}

	return out;
}

/**
 * Code made safe to keep: each secret (found in what the code typed, see learning.ts) becomes
 * {{secretN}}. Undefined when a secret isn't written literally in a string in the code (the code
 * built or read it), since then it can't be taken out: such code isn't kept.
 */
export function redactCode(code: string, secrets: string[]): {code: string; params: Record<string, string>} | undefined {
	if (secrets.length === 0) {
		return {code, params: {}};
	}

	try {
		return {
			code: parameterizeCode(code, Object.fromEntries(secrets.map((v, i) => [v, `secret${i + 1}`]))),
			params: Object.fromEntries(secrets.map((_, i) => [`secret${i + 1}`, 'a password or code typed here (never stored; ask the user or use what they gave you)'])),
		};
	} catch {
		return undefined;
	}
}
