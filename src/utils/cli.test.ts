import {describe, expect, it} from 'vitest';
import {parseRunArgs} from './cli.js';

describe('parseRunArgs', () => {
	it('reads the name, params (values may hold = and spaces) and flags', () => {
		expect(parseRunArgs(['chrome.open_url', 'url=https://a.b/?x=1', 'note=two words', '--show', '--pace-ms', '900'])).toEqual({
			name: 'chrome.open_url', params: {url: 'https://a.b/?x=1', note: 'two words'}, show: true, paceMs: 900,
		});
		expect(parseRunArgs(['studio.publish'])).toEqual({name: 'studio.publish', params: {}, show: false});
	});

	it('rejects what it does not understand', () => {
		expect(() => parseRunArgs([])).toThrow(/usage/);
		expect(() => parseRunArgs(['--show'])).toThrow(/usage/);
		expect(() => parseRunArgs(['x', 'oops'])).toThrow(/Not a param=value: oops/);
		expect(() => parseRunArgs(['x', '--pace-ms', 'soon'])).toThrow(/--pace-ms needs a number/);
	});
});
