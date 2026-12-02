import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {describe, it, expect} from 'vitest';
import {explain, HelperError, permissionAppName} from './perceptionHelper.js';

describe('explain', () => {
	it('names the app to allow when a permission is missing', () => {
		const app = permissionAppName();
		expect(explain(new HelperError('no', 'no_accessibility')).message)
			.toBe(`Accessibility permission is missing. Allow "${app}" in System Settings > Privacy & Security > Accessibility, then restart it.`);
		expect(explain(new HelperError('no', 'no_screen_capture')).message)
			.toMatch(new RegExp(`Screen Recording permission is missing .*Allow "${app}" in System Settings > Privacy & Security > Screen & System Audio Recording`));
	});

	it('passes other errors through', () => {
		expect(explain(new HelperError('Google Chrome has no open window', 'no_window')).message).toBe('Google Chrome has no open window');
	});
});

// App names given as `app` (findApp in helper/perception-helper.swift), checked through the helper's
// matchapp command. Needs `npm run build` on macOS.
const helperBin = fileURLToPath(new URL('../../dist/bin/perception-helper', import.meta.url));
const apps = [
	['Finder', 'com.apple.finder', 'Finder'],
	['Roblox Studio', 'com.roblox.RobloxStudio', 'RobloxStudio'],
	['Google Chrome', 'com.google.Chrome', 'Google Chrome'],
	['Google Chrome Helper', 'com.google.Chrome.helper', 'Google Chrome Helper'],
];
const matchApp = (text: string): number => {
	const out = execFileSync(helperBin, {
		input: `${JSON.stringify({
			id: 1, cmd: 'matchapp', text, apps,
		})}\n`, encoding: 'utf8',
	});
	return (JSON.parse(out.trim().split('\n')[0]!) as {result: {index: number}}).result.index;
};

describe.skipIf(process.platform !== 'darwin' || !existsSync(helperBin))('app name matching', () => {
	it('accepts the process name without the space ("RobloxStudio" for "Roblox Studio")', () => {
		expect(matchApp('Roblox Studio')).toBe(1);
		expect(matchApp('RobloxStudio')).toBe(1);
		expect(matchApp('robloxstudio')).toBe(1);
		expect(matchApp('com.roblox.RobloxStudio')).toBe(1);
	});

	it('prefers an exact name over a prefix, and still takes a prefix', () => {
		expect(matchApp('Google Chrome')).toBe(2);
		expect(matchApp('Roblox')).toBe(1);
		expect(matchApp('Nope')).toBe(-1);
	});
});

// The Windows helper (helper/perception-helper-win.cs) matches [name, process, executable, title]:
// the exe's file description, its process name, the exe and the window title. Needs `npm run build` on Windows.
const winHelperBin = fileURLToPath(new URL('../../dist/bin/perception-helper.exe', import.meta.url));
const winApps = [
	['Google Chrome', 'chrome', 'chrome.exe', 'Inbox - Google Chrome'],
	['Roblox Studio', 'RobloxStudio', 'RobloxStudio.exe', 'Place1 - Roblox Studio'],
	['Windows Explorer', 'explorer', 'explorer.exe', 'Downloads'],
	['Calculator', 'CalculatorApp', 'CalculatorApp.exe', 'Calculator'],
	['Microsoft Edge', 'msedge', 'msedge.exe', 'New tab - Microsoft Edge'],
];
const matchWinApp = (text: string): number => {
	const out = execFileSync(winHelperBin, {
		input: `${JSON.stringify({
			id: 1, cmd: 'matchapp', text, apps: winApps,
		})}\n`, encoding: 'utf8',
	});
	return (JSON.parse(out.trim().split('\n')[0]!) as {result: {index: number}}).result.index;
};

// Spawns the helper exe once per call: the first spawns on a fresh CI runner take seconds (antivirus scan).
describe.skipIf(process.platform !== 'win32' || !existsSync(winHelperBin))('app name matching (Windows)', {timeout: 30_000}, () => {
	it('accepts the description, the process name or the exe', () => {
		expect(matchWinApp('Google Chrome')).toBe(0);
		expect(matchWinApp('chrome')).toBe(0);
		expect(matchWinApp('chrome.exe')).toBe(0);
		expect(matchWinApp('RobloxStudio')).toBe(1);
		expect(matchWinApp('roblox studio')).toBe(1);
	});

	it('takes a prefix, a word of the name, or a window title', () => {
		expect(matchWinApp('Roblox')).toBe(1);
		expect(matchWinApp('Edge')).toBe(4);
		expect(matchWinApp('Explorer')).toBe(2);
		expect(matchWinApp('Calculator')).toBe(3);
		expect(matchWinApp('Nope')).toBe(-1);
	});
});
