/* eslint-disable no-template-curly-in-string -- the tests are about ${…} inside strings */
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
	checkPlaceholders, escapeForString, fillCode, parameterizeCode, redactCode, stringRanges,
} from './codeMemory.js';
import {Learner} from './learning.js';
import {MemoryStore} from './memory.js';

// Evaluates a string expression the way the code would see it
// eslint-disable-next-line no-new-func
const evalString = (expr: string): unknown => new Function(`return ${expr};`)();

describe('escapeForString', () => {
	const nasty = 'a"b\'c`d${e}\\f\ng); process.exit(1); ("';
	it.each(['"', '\'', '`'])('keeps any value a plain string inside %s quotes', (q) => {
		expect(evalString(`${q}${escapeForString(nasty)}${q}`)).toBe(nasty);
	});
});

describe('stringRanges and checkPlaceholders', () => {
	it('finds strings, skipping comments, and code inside template ${…}', () => {
		const code = 'type("a"); // "not a string"\nconst x = `t ${f({k: "in"})} u`; /* \'no\' */ key(\'b\')';
		const texts = stringRanges(code).map(([s, e]) => code.slice(s, e));
		expect(texts).toEqual(['a', 't ', 'in', ' u', 'b']);
	});

	it('takes placeholders inside strings and refuses them outside', () => {
		expect(() => {
			checkPlaceholders('await type("{{url}}\\n"); await wait(Number(`{{secs}}`))');
		}).not.toThrow();
		expect(() => {
			checkPlaceholders('await wait({{secs}})');
		}).toThrow(/must be inside a string/);
		expect(() => {
			checkPlaceholders('// {{x}}\nawait key("a")');
		}).toThrow(/must be inside a string/);
	});
});

describe('fillCode', () => {
	it('fills escaped values, so a param can only change text', () => {
		const filled = fillCode('return "{{name}}"', {name: '"); throw new Error("pwned'}, {name: 'who'});
		expect(evalString(`(() => { ${filled} })()`)).toBe('"); throw new Error("pwned');
	});

	it('names missing and unknown params', () => {
		expect(() => fillCode('type("{{a}}")', {}, {a: 'x'})).toThrow(/Missing parameter\(s\): a \(x\)/);
		expect(() => fillCode('type("x")', {b: '1'}, {})).toThrow(/Unknown parameter/);
	});
});

describe('parameterizeCode', () => {
	it('swaps literals inside strings only, longest first', () => {
		const code = 'await type("example.com/team/42\\n"); const example = 1; await find("example.com")';
		expect(parameterizeCode(code, {'example.com/team/42': 'url', 'example.com': 'site'}))
			.toBe('await type("{{url}}\\n"); const example = 1; await find("{{site}}")');
	});

	it('finds a literal as it is written in the source, escapes and all', () => {
		expect(parameterizeCode('type("say \\"hi\\"")', {'say "hi"': 'msg'})).toBe('type("{{msg}}")');
	});

	it('refuses a literal that is not in a string', () => {
		expect(() => parameterizeCode('await wait(600)', {600: 'n'})).toThrow(/doesn't appear in a string/);
	});
});

describe('redactCode', () => {
	it('takes typed secrets out of the code', () => {
		expect(redactCode('await click_text("Password"); await type("Hunter2!x\\n")', ['Hunter2!x'])).toEqual({
			code: 'await click_text("Password"); await type("{{secret1}}\\n")',
			params: {secret1: expect.stringContaining('never stored') as unknown},
		});
	});

	it('gives up on code that built its secret, so it is not kept', () => {
		expect(redactCode('await type(["Hun", "ter2!x"].join(""))', ['Hunter2!x'])).toBeUndefined();
	});
});

describe('Learner.afterCode', () => {
	const setup = () => {
		const store = new MemoryStore(mkdtempSync(join(tmpdir(), 'cu-code-mem-')));
		return {store, learner: new Learner(store)};
	};

	const ok = {ok: true, steps: [{action: 'key'}, {action: 'type'}, {action: 'wait_for'}]};
	const executed = [{action: 'key', text: 'cmd+l'}, {action: 'type', text: 'example.com\n'}, {action: 'wait_for', text: 'Example'}];

	it('keeps code that worked as a recent entry that replays as code', () => {
		const {store, learner} = setup();
		const code = 'await key("cmd+l"); await type("example.com\\n"); await wait_for("Example");';
		const {kept_as: kept} = learner.afterCode(code, executed, ok, {app: 'Safari'});
		expect(kept).toMatch(/^recent\./);
		const w = store.getWorkflow(kept!)!;
		expect(w).toMatchObject({code, steps: [], app: 'Safari'});
		expect(w.description).toMatch(/example\.com/);
		expect(learner.lastCode).toBe(code);
		// The same code again is counted, not kept twice
		expect(learner.afterCode(code, executed, ok).kept_as).toBe(kept);
		expect(store.listRecent()).toHaveLength(1);
	});

	it('keeps a typed password out of memory', () => {
		const {store, learner} = setup();
		const steps = [{action: 'click_text', text: 'Password'}, {action: 'type', text: 'Hunter2!x\n'}, {action: 'key', text: 'enter'}];
		const {kept_as: kept} = learner.afterCode('await click_text("Password"); await type("Hunter2!x\\n"); await key("enter");', steps, ok);
		const w = store.getWorkflow(kept!)!;
		expect(w.code).not.toContain('Hunter2');
		expect(w.code).toContain('{{secret1}}');
		expect(JSON.stringify(w)).not.toContain('Hunter2');
	});

	it('keeps nothing from a failed run, a short one, or a replay', () => {
		const {store, learner} = setup();
		expect(learner.afterCode('x', executed, {ok: false, steps: []})).toEqual({});
		expect(learner.afterCode('x', executed.slice(0, 2), ok)).toEqual({});
		expect(learner.afterCode('x', executed, ok, {workflow: 'recent.12345678'})).toEqual({});
		expect(store.listRecent()).toHaveLength(0);
	});
});
