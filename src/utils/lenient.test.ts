import {describe, expect, it} from 'vitest';
import {lenient} from './lenient.js';

describe('lenient', () => {
	it('takes key combos in the shapes models guess', () => {
		expect(lenient({action: 'key', press: 'cmd+a'})).toEqual({action: 'key', text: 'cmd+a'});
		expect(lenient({action: 'key', key: 'Return'})).toEqual({action: 'key', text: 'Return'});
		expect(lenient({action: 'key', text: ['cmd', 'n']})).toEqual({action: 'key', text: 'cmd+n'});
		expect(lenient({action: 'key', text: 'l', modifiers: ['cmd']})).toEqual({action: 'key', text: 'cmd+l'});
		expect(lenient({action: 'key', text: 'cmd+s'})).toEqual({action: 'key', text: 'cmd+s'});
	});

	it('reads a wait above a minute as milliseconds', () => {
		expect(lenient({action: 'wait', duration: 500})).toEqual({action: 'wait', duration: 0.5});
		expect(lenient({action: 'wait', duration: 2})).toEqual({action: 'wait', duration: 2});
		expect(lenient({action: 'wait', ms: 300})).toEqual({action: 'wait', duration: 0.3});
	});

	it('takes app_script with its script under code', () => {
		expect(lenient({action: 'app_script', code: 'tell app "X" to activate'})).toEqual({action: 'app_script', text: 'tell app "X" to activate'});
	});

	it('takes wait_for any of one text as that text', () => {
		expect(lenient({action: 'wait_for', any: ['Untitled'], timeout: 5})).toEqual({action: 'wait_for', text: 'Untitled', timeout: 5});
		expect(lenient({action: 'wait_for', any: ['A', 'B']})).toEqual({action: 'wait_for', any: ['A', 'B']});
	});

	it('rewrites nested steps and sequence tracks', () => {
		expect(lenient([{action: 'if', then: [{action: 'key', press: 'esc'}]}])).toEqual([{action: 'if', then: [{action: 'key', text: 'esc'}]}]);
		expect(lenient({tracks: [[{action: 'key', key: 'cmd+a'}, {action: 'wait', duration: 1200}]]})).toEqual({tracks: [[{action: 'key', text: 'cmd+a'}, {action: 'wait', duration: 1.2}]]});
	});
});
