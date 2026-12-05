import {
	afterEach, describe, expect, it,
} from 'vitest';
import {
	appScript, appScriptsAllowed, appScriptsEnv, explainAppleEvents, openKind,
} from './native.js';
import {validateScript} from './script.js';
import {redactSecrets} from './learning.js';

const none = () => false;

describe('openKind', () => {
	it('tells URLs, paths and app names apart', () => {
		expect(openKind('https://example.com', none)).toBe('url');
		expect(openKind('mailto:a@b.c', none)).toBe('url');
		expect(openKind('roblox-studio:1+launchmode:edit', none)).toBe('url');
		expect(openKind('www.example.com', none)).toBe('url');
		expect(openKind('/Users/me/report.pdf', none)).toBe('path');
		expect(openKind('~/Downloads', none)).toBe('path');
		expect(openKind('C:\\Users\\me\\report.pdf', none)).toBe('path');
		expect(openKind('report.pdf', () => true)).toBe('path');
		expect(openKind('Calculator', none)).toBe('app');
		expect(openKind('Roblox Studio', none)).toBe('app');
	});
});

describe('app_script', () => {
	afterEach(() => {
		process.env.COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS = '';
	});

	it('is on unless the server turns it off', async () => {
		expect(appScriptsAllowed()).toBe(true);
		for (const off of ['0', 'false', 'No', ' off ']) {
			process.env[appScriptsEnv] = off;
			expect(appScriptsAllowed()).toBe(false);
		}

		process.env[appScriptsEnv] = '0';
		await expect(appScript('return 1')).rejects.toThrow(/turned off on this server \(COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS=0\)/);
		process.env[appScriptsEnv] = 'yes';
		expect(appScriptsAllowed()).toBe(true);
	});

	it.runIf(process.platform === 'darwin')('runs AppleScript and JXA on macOS with no setting at all', async () => {
		expect(await appScript('return 6 * 7')).toEqual({output: '42'});
		expect(await appScript('[1, 2].map((x) => x * 2).join(",")', 'jxa')).toEqual({output: '2,4'});
		await expect(appScript('Write-Output 1', 'powershell')).rejects.toThrow(/Windows only/);
	});
});

describe('explainAppleEvents', () => {
	it('names the permission behind a hang or a refusal', () => {
		expect(explainAppleEvents(new Error('Command failed (timed out after 30 s)')).message).toMatch(/asking on screen/);
		expect(explainAppleEvents(new Error('execution error: Not authorized to send Apple events to TextEdit. (-1743)')).message).toMatch(/Privacy & Security > Automation/);
		expect(explainAppleEvents(new Error('syntax error')).message).toBe('syntax error');
	});
});

describe('native steps in scripts', () => {
	const space = {scale: 1, width: 1440, height: 900};
	it('validate', () => {
		expect(() => validateScript([
			{action: 'open', text: 'Calculator'},
			{action: 'paste', text: 'hello'},
			{action: 'clipboard_set', text: ''},
			{action: 'clipboard_get'},
			{action: 'app_script', text: 'return 1', language: 'jxa'},
		], space)).not.toThrow();
		expect(() => validateScript([{action: 'open'}], space)).toThrow(/step 0 \(open\): text is required/);
		expect(() => validateScript([{action: 'app_script', text: 'x', language: 'bash'}], space)).toThrow();
	});

	it('keep pasted passwords out of memory', () => {
		const {steps} = redactSecrets([{action: 'click_text', text: 'Password'}, {action: 'paste', text: 'correct horse'}]);
		expect(steps[1]).toEqual({action: 'paste', text: '{{secret1}}'});
	});
});
