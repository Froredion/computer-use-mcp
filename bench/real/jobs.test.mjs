import {describe, expect, it} from 'vitest';
import {
	calcPattern, decodeText, headingPattern, macJobs, psQuote, windowsJobs, windowsVersionCheck,
} from './jobs.mjs';

describe('real-screen bench jobs', () => {
	it('checks the held-out sign-up form by the code its inputs give', async () => {
		const {macJobs: mac, confirmationCode, signup} = await import('./jobs.mjs');
		const form = mac({benchDir: '/x'}).tasks.find((t) => t.id === 'H2-safari-form');
		expect(form.check(`The code is ${confirmationCode(`${signup.name}|${signup.email}|${signup.plan}`)}.`)).toBe(true);
		expect(form.check(`The code is ${confirmationCode(`${signup.name}|${signup.email}|Pro`)}.`)).toBe(false);
	});

	it('has the same jobs on macOS and Windows', () => {
		const ids = (jobs) => jobs.tasks.map((t) => `${t.id.split('-')[0]}${t.heldOut ? '*' : ''}`);
		// Building the sets runs no command that matters off their OS: version reads come back empty
		expect(ids(macJobs({benchDir: '/x'}))).toEqual(['T1', 'T2', 'T3', 'T4', 'H1*', 'H2*', 'H3*']);
		const win = windowsJobs({benchDir: 'C:\\Users\\Player1\\cu-bench'});
		expect(ids(win)).toEqual(['T1', 'T2', 'T3', 'T4', 'H1*', 'H2*', 'H3*']);
		for (const task of win.tasks) {
			expect(typeof task.open).toBe('function');
			expect(typeof task.quit).toBe('function');
			expect(typeof task.inUse).toBe('function');
		}

		// The Save dialog doesn't expand ~, so the Notepad prompt names the folder in full
		expect(win.tasks[1].prompt).toContain('C:\\Users\\Player1\\cu-bench');
	});

	it('reads the calculator result as Calculator shows it on either OS', () => {
		for (const answer of ['178377', '178,377', '178 377', '178.377', '178\u202F377', 'The result is 178,377.']) {
			expect(calcPattern.test(answer)).toBe(true);
		}

		expect(calcPattern.test('178,376')).toBe(false);
	});

	it('wants the heading of the page the link opens, not example.com\'s own', () => {
		expect(headingPattern.test('The heading is "Example Domains".')).toBe(true);
		expect(headingPattern.test('Example Domain')).toBe(false);
	});

	it('checks the Windows version and build from Settings', () => {
		const check = windowsVersionCheck({DisplayVersion: '24H2', CurrentBuild: '26100', UBR: 2605});
		expect(check('Version 24H2, OS build 26100.2605')).toBe(true);
		expect(check('Version 24h2 (OS build 26100)')).toBe(true);
		expect(check('Version 24H2')).toBe(false);
		expect(check('OS build 26100.2605')).toBe(false);
		// Older Windows 10 reports ReleaseId only; and with nothing read, nothing passes
		expect(windowsVersionCheck({ReleaseId: '1809', CurrentBuild: '17763'})('1809, build 17763.1')).toBe(true);
		expect(windowsVersionCheck({})('Version 24H2, OS build 26100')).toBe(false);
	});

	it('decodes what Notepad saves', () => {
		const text = 'Benchmark note: the quick brown fox';
		expect(decodeText(Buffer.from(text))).toBe(text);
		expect(decodeText(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text)]))).toBe(text);
		expect(decodeText(Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')]))).toBe(text);
		expect(decodeText(Buffer.concat([Buffer.from([0xFE, 0xFF]), Buffer.from(text, 'utf16le').swap16()]))).toBe(text);
	});

	it('reads Windows\' mode as Settings names it', async () => {
		const {windowsMode} = await import('./jobs.mjs');
		expect(windowsMode({apps: 1, system: 1})).toBe('Light');
		expect(windowsMode({apps: 0, system: 0})).toBe('Dark');
		expect(windowsMode({apps: 1, system: 0})).toBe('Custom');
		expect(windowsMode({})).toBe('Light');
		expect(windowsMode({system: 0})).toBe('Custom');
	});

	it('checks BUA Dive by its trace, not by the goal its banner repeats', async () => {
		const {buaDiveAnswer} = await import('./jobs.mjs');
		const out = '=== BUA Dive Run ===\r\nProvider: Antigravity | Model: gemini-helium (Low)\r\nGoal: tell me the heading Example Domains\r\n- **Goal**: tell me the heading Example Domains\r\n\r\n## Summary\r\nDone.';
		expect(buaDiveAnswer(out)).not.toContain('Example Domains');
		expect(buaDiveAnswer(out)).toContain('Done.');
	});

	it('quotes PowerShell strings', () => {
		expect(psQuote('C:\\Users\\O\'Brien\\x')).toBe('\'C:\\Users\\O\'\'Brien\\x\'');
	});
});
