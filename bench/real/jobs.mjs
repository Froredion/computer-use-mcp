// The real-screen benchmark's jobs, one set per OS. Each job knows how to give its app a clean start
// (open), close it again (quit), whether someone else is using it (inUse: the bench quits apps between
// runs, so it won't start while one of yours is open), and how to check the result by script (check).
// run.mjs picks the set for the platform it runs on; the four jobs match one for one across systems.
import {execFileSync} from 'node:child_process';
import {
	existsSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';

export const guard = ' Only work in that app; leave every other window alone.';
export const noteText = 'Benchmark note: the quick brown fox jumps over the lazy dog.';
const noteCheck = 'the quick brown fox jumps over the lazy dog';
export const calcPattern = /178[,.\s\u00A0\u202F']?377/;
export const headingPattern = /Example Domains/i;

export const sh = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true}).trim();
	} catch {
		return '';
	}
};

const noteFile = (benchDir) => readdirSync(benchDir).find((f) => f.startsWith('note1'));

// ---------------------------------------------------------------- macOS

/**
 * Killing TextEdit keeps a run's unsaved document (in its autosave folder, or as "Untitled N.rtf" or named from
 * its first line in its iCloud folder) and reopens it on the next launch, so later runs start among a pile of old windows. Removes those, and only those holding the
 * bench's note: nothing anyone else wrote.
 */
function discardTextEditDrafts() {
	const dirs = [
		join(homedir(), 'Library/Mobile Documents/com~apple~TextEdit/Documents'),
		join(homedir(), 'Library/Containers/com.apple.TextEdit/Data/Library/Autosave Information'),
	];
	for (const dir of dirs.filter((d) => existsSync(d))) {
		for (const file of readdirSync(dir).filter((f) => f.endsWith('.rtf'))) {
			if (sh('textutil', ['-convert', 'txt', '-stdout', join(dir, file)]).includes(noteCheck)) {
				rmSync(join(dir, file), {force: true});
			}
		}
	}
}

/** The sign-up form's confirmation code: a hash of what was entered, so a wrong field gives a wrong code. Same code in the page. */
const codeSource = 'function confirmationCode(s) { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 1000003; return \'CU-\' + h.toString(36).toUpperCase(); }';
// eslint-disable-next-line no-new-func
export const confirmationCode = new Function(`${codeSource}; return confirmationCode;`)();
export const signup = {name: 'Dana Reyes', email: 'dana@example.org', plan: 'Team'};

const signupPage = `<!doctype html><meta charset="utf-8"><title>Sign up</title>
<style>body{font:16px -apple-system,sans-serif;margin:40px;max-width:420px}label{display:block;margin:14px 0 4px}input,select{font-size:16px;width:100%}#agree{width:auto}button{margin-top:18px;font-size:16px}</style>
<h1>Sign up</h1>
<form id="f">
<label for="name">Full name</label><input id="name" name="name">
<label for="email">Email</label><input id="email" name="email" type="email">
<label for="plan">Plan</label><select id="plan" name="plan"><option>Basic</option><option>Pro</option><option>Team</option></select>
<label><input id="agree" type="checkbox"> I agree to the terms</label>
<button type="submit">Create account</button>
</form>
<p id="out"></p>
<script>${codeSource}
document.getElementById('f').addEventListener('submit', (e) => {
	e.preventDefault();
	const v = (id) => document.getElementById(id).value.trim();
	const out = document.getElementById('out');
	if (!document.getElementById('agree').checked) { out.textContent = 'Please agree to the terms.'; return; }
	out.textContent = 'Account created. Confirmation code: ' + confirmationCode(v('name') + '|' + v('email') + '|' + v('plan'));
});
</script>`;

/** Appearance in System Settings: Auto when it switches by itself, else Dark or Light. */
const appearance = () => (sh('defaults', ['read', '-g', 'AppleInterfaceStyleSwitchesAutomatically']) === '1'
	? 'Auto'
	: (sh('defaults', ['read', '-g', 'AppleInterfaceStyle']) === 'Dark' ? 'Dark' : 'Light'));

export function macJobs({benchDir}) {
	const macosVersion = sh('sw_vers', ['-productVersion']);
	const app = (name) => ({
		app: name,
		open: () => sh('open', ['-a', name]),
		quit: () => sh('pkill', ['-x', name]),
		inUse: () => Boolean(sh('pgrep', ['-x', name])),
	});
	return {
		os: `macOS ${macosVersion}`,
		tasks: [
			{
				id: 'T1-calculator',
				...app('Calculator'),
				// Calculator keeps its display between launches: clear it (Escape twice is All Clear), or a
				// run can start with the last run's answer already showing
				open() {
					sh('open', ['-a', 'Calculator']);
					sh('osascript', ['-e', 'delay 1', '-e', 'tell application "Calculator" to activate', '-e', 'tell application "System Events" to tell process "Calculator" to repeat 2 times', '-e', 'key code 53', '-e', 'end repeat']);
				},
				prompt: `Use the Calculator app, which is open, to work out 4821 × 37, and tell me the result.${guard}`,
				check: (answer) => calcPattern.test(answer),
			},
			{
				id: 'T2-textedit-save',
				...app('TextEdit'),
				// Without its restored windows: each run starts from the same clean TextEdit
				open: () => sh('open', ['-a', 'TextEdit', '--args', '-ApplePersistenceIgnoreState', 'YES']),
				quit() {
					sh('pkill', ['-x', 'TextEdit']);
					discardTextEditDrafts();
				},
				prompt: `In TextEdit, which is open, make a new document containing exactly this text: ${noteText} Then save it in the folder ~/cu-bench with the name note1.${guard}`,
				check() {
					const file = noteFile(benchDir);
					return Boolean(file) && sh('textutil', ['-convert', 'txt', '-stdout', join(benchDir, file)]).includes(noteCheck);
				},
			},
			{
				id: 'T3-safari-link',
				...app('Safari'),
				prompt: `In Safari, which is open, go to https://example.com, follow the page's link to learn more, and tell me the main heading of the page that link opens.${guard}`,
				check: (answer) => headingPattern.test(answer),
			},
			{
				id: 'T4-settings-version',
				...app('System Settings'),
				prompt: `In System Settings, which is open, find this Mac's macOS version number (it's under General, then About) and tell me the number.${guard}`,
				check: (answer) => answer.includes(macosVersion),
			},
			// Held out: jobs nothing in the server was tuned on, run only when asked for (--only H), to check
			// a lead on T1-T4 isn't just fitting those four. Each uses only files the bench makes in ~/cu-bench
			{
				id: 'H1-finder-rename',
				app: 'Finder',
				heldOut: true,
				// Finder always runs: open a window on the bench folder, and close only that one after
				open() {
					writeFileSync(join(benchDir, 'draft-report.txt'), 'Quarterly numbers, draft.\n');
					sh('open', [benchDir]);
				},
				quit: () => sh('osascript', ['-e', 'tell application "Finder" to close (every window whose name is "cu-bench")']),
				inUse: () => false,
				prompt: `In Finder, a window showing the folder cu-bench is open. Rename the file draft-report.txt in it to final-report.txt.${guard}`,
				check: () => existsSync(join(benchDir, 'final-report.txt')) && !existsSync(join(benchDir, 'draft-report.txt')),
			},
			{
				id: 'H2-safari-form',
				...app('Safari'),
				heldOut: true,
				open() {
					writeFileSync(join(benchDir, 'signup.html'), signupPage);
					sh('open', ['-a', 'Safari', join(benchDir, 'signup.html')]);
				},
				prompt: `In Safari, which is open on a sign-up form, fill it in: full name ${signup.name}, email ${signup.email}, plan ${signup.plan}, and agree to the terms. Then submit it and tell me the confirmation code the page shows.${guard}`,
				check: (answer) => answer.includes(confirmationCode(`${signup.name}|${signup.email}|${signup.plan}`)),
			},
			{
				id: 'H3-settings-appearance',
				...app('System Settings'),
				heldOut: true,
				prompt: `In System Settings, which is open, find whether this Mac's Appearance is set to Light, Dark or Auto, and tell me which.${guard}`,
				check: (answer) => new RegExp(`\\b${appearance()}\\b`, 'i').test(answer),
			},
		],
	};
}

// ---------------------------------------------------------------- Windows

/** Runs a PowerShell script, passed encoded so no quoting survives the command line to be wrong. */
export const ps = (script) => sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);

/** A single-quoted PowerShell string literal. */
export const psQuote = (s) => `'${String(s).replaceAll('\'', '\'\'')}'`;

/** Notepad saves UTF-8 (with or without a BOM) on Windows 11; older ones could save UTF-16 or ANSI. */
export function decodeText(buf) {
	if (buf[0] === 0xFF && buf[1] === 0xFE) {
		return buf.subarray(2).toString('utf16le');
	}

	if (buf[0] === 0xFE && buf[1] === 0xFF) {
		return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
	}

	return buf.toString('utf8').replace(/^\uFEFF/, '');
}

/**
 * Settings → System → About shows "Version 24H2" and "OS build 26100.2605". The answer must name the
 * version (where Windows reports one) and the build.
 */
export function windowsVersionCheck(info) {
	const version = info.DisplayVersion || info.ReleaseId;
	const build = String(info.CurrentBuild ?? '');
	return (answer) => Boolean(build)
		&& answer.includes(build)
		&& (!version || answer.toLowerCase().includes(String(version).toLowerCase()));
}

export function readWindowsVersion() {
	const json = ps('Get-ItemProperty \'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\' | Select-Object ProductName,DisplayVersion,ReleaseId,CurrentBuild,UBR | ConvertTo-Json -Compress');
	try {
		return JSON.parse(json);
	} catch {
		return {};
	}
}

const running = (...names) => ps(`Get-Process -Name ${names.map(psQuote).join(',')} -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Id`) !== '';
const kill = (...names) => ps(`Get-Process -Name ${names.map(psQuote).join(',')} -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue`);

/**
 * Edge runs in its own profile, so the bench never touches yours and can close exactly its own
 * windows. The profile persists between runs (and benches), so its first-run screens appear once:
 * `npm run bench:real -- --edge-profile` opens it to dismiss them before timing anything.
 */
export const edgeProfileDir = () => join(process.env.LOCALAPPDATA ?? tmpdir(), 'cu-bench-edge');

export function openEdgeProfile(url = 'about:blank') {
	const args = [`--user-data-dir="${edgeProfileDir()}"`, '--no-first-run', '--no-default-browser-check', '--start-maximized', url];
	return ps(`Start-Process msedge -ArgumentList @(${args.map(psQuote).join(',')})`);
}

const quitEdgeProfile = () => ps(`Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like ${psQuote(`*${edgeProfileDir()}*`)} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);

export function windowsJobs({benchDir}) {
	const info = readWindowsVersion();
	const winVersion = [info.ProductName, info.DisplayVersion || info.ReleaseId, info.CurrentBuild && `build ${info.CurrentBuild}.${info.UBR ?? 0}`].filter(Boolean).join(' ');
	return {
		os: winVersion || 'Windows',
		tasks: [
			{
				id: 'T1-calculator',
				app: 'Calculator',
				// Windows 11's process is CalculatorApp, Windows 10's Calculator; calc.exe only launches it
				open: () => ps('Start-Process calc.exe'),
				quit: () => kill('CalculatorApp', 'Calculator'),
				inUse: () => running('CalculatorApp', 'Calculator'),
				prompt: `Use the Calculator app, which is open, to work out 4821 × 37, and tell me the result.${guard}`,
				check: (answer) => calcPattern.test(answer),
			},
			{
				id: 'T2-notepad-save',
				app: 'Notepad',
				open: () => ps('Start-Process notepad.exe'),
				quit() {
					kill('Notepad');
					discardNotepadTabs(benchDir);
				},
				inUse: () => running('Notepad'),
				// The full path, since the Save dialog doesn't expand ~
				prompt: `In Notepad, which is open, make a new document containing exactly this text: ${noteText} Then save it in the folder ${benchDir} with the name note1.${guard}`,
				check() {
					const file = noteFile(benchDir);
					return Boolean(file) && decodeText(readFileSync(join(benchDir, file))).includes(noteCheck);
				},
			},
			{
				id: 'T3-edge-link',
				app: 'Microsoft Edge',
				open: () => openEdgeProfile(),
				quit: quitEdgeProfile,
				// Your own Edge is a separate profile, so only a visible window of it could confuse the model
				inUse: () => ps('Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 -ExpandProperty Id') !== '',
				prompt: `In Microsoft Edge, which is open, go to https://example.com, follow the page's link to learn more, and tell me the main heading of the page that link opens.${guard}`,
				check: (answer) => headingPattern.test(answer),
			},
			{
				id: 'T4-settings-version',
				app: 'Settings',
				open: () => ps('Start-Process ms-settings:'),
				quit: () => kill('SystemSettings'),
				// Settings holds nothing to lose, and Windows often keeps it suspended in the background
				inUse: () => false,
				prompt: `In Settings, which is open, find this PC's Windows version (it's under System, then About, in Windows specifications) and tell me its Version and its OS build.${guard}`,
				check: windowsVersionCheck(info),
			},
			// Held out, as on macOS: run only with --only H, using only files the bench makes in %USERPROFILE%\cu-bench
			{
				id: 'H1-explorer-rename',
				app: 'File Explorer',
				heldOut: true,
				// Explorer always runs (it's the shell): open a window on the bench folder, and close only that one after
				open() {
					writeFileSync(join(benchDir, 'draft-report.txt'), 'Quarterly numbers, draft.\r\n');
					ps(`Start-Process explorer.exe -ArgumentList ${psQuote(benchDir)}`);
				},
				quit: () => closeExplorerWindows(benchDir),
				inUse: () => false,
				// Explorer hides known extensions by default, so the file may show as "draft-report": the check wants the real name
				prompt: `In File Explorer, a window showing the folder cu-bench is open. Rename the file draft-report.txt in it to final-report.txt.${guard}`,
				check: () => existsSync(join(benchDir, 'final-report.txt')) && !existsSync(join(benchDir, 'draft-report.txt')),
			},
			{
				id: 'H2-edge-form',
				app: 'Microsoft Edge',
				heldOut: true,
				open() {
					writeFileSync(join(benchDir, 'signup.html'), signupPage);
					openEdgeProfile(pathToFileURL(join(benchDir, 'signup.html')).href);
				},
				quit: quitEdgeProfile,
				inUse: () => ps('Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 -ExpandProperty Id') !== '',
				prompt: `In Microsoft Edge, which is open on a sign-up form, fill it in: full name ${signup.name}, email ${signup.email}, plan ${signup.plan}, and agree to the terms. Then submit it and tell me the confirmation code the page shows.${guard}`,
				check: (answer) => answer.includes(confirmationCode(`${signup.name}|${signup.email}|${signup.plan}`)),
			},
			{
				id: 'H3-settings-mode',
				app: 'Settings',
				heldOut: true,
				open: () => ps('Start-Process ms-settings:'),
				quit: () => kill('SystemSettings'),
				inUse: () => false,
				prompt: `In Settings, which is open, find whether this PC's mode (under Personalization, then Colors, "Choose your mode") is set to Light, Dark or Custom, and tell me which.${guard}`,
				check: (answer) => new RegExp(`\\b${windowsMode(readWindowsMode())}\\b`, 'i').test(answer),
			},
		],
	};
}

/** Settings' "Choose your mode": Light or Dark when Windows and apps agree, Custom when they differ. */
export function windowsMode({apps = 1, system = 1}) {
	// A value never written is Windows' default, light
	if (Boolean(apps) === Boolean(system)) {
		return apps ? 'Light' : 'Dark';
	}

	return 'Custom';
}

function readWindowsMode() {
	const json = ps('Get-ItemProperty \'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\' -ErrorAction SilentlyContinue | Select-Object AppsUseLightTheme,SystemUsesLightTheme | ConvertTo-Json -Compress');
	try {
		const v = JSON.parse(json);
		return {apps: v.AppsUseLightTheme ?? undefined, system: v.SystemUsesLightTheme ?? undefined};
	} catch {
		return {};
	}
}

/**
 * Windows 11 Notepad keeps each open tab, saved or not, in its TabState folder and reopens them all on the next
 * launch, so a killed run's tab would greet the next run. Removes the bench's tabs, with the files that go with
 * them, and nothing else: an unsaved tab holds the note's text, a saved one the path of the file in BENCHDIR
 * (both as UTF-16, at either byte alignment). Notepad may hold a file a moment after it's killed: retried.
 */
function discardNotepadTabs(benchDir) {
	const dir = join(process.env.LOCALAPPDATA ?? '', 'Packages', 'Microsoft.WindowsNotepad_8wekyb3d8bbwe', 'LocalState', 'TabState');
	if (!process.env.LOCALAPPDATA || !existsSync(dir)) {
		return;
	}

	const markers = ['benchmark note', `${basename(benchDir)}\\note1`.toLowerCase()];
	const isOurs = (buf) => [buf, buf.subarray(1)].some((b) => {
		const text = b.toString('utf16le').toLowerCase();
		return markers.some((m) => text.includes(m));
	});
	for (let attempt = 0; attempt < 10; attempt++) {
		const files = readdirSync(dir);
		const ours = new Set(files.filter((f) => {
			try {
				return isOurs(readFileSync(join(dir, f)));
			} catch {
				return false;
			}
		}).map((f) => f.split('.')[0]));
		let locked = false;
		for (const file of files.filter((f) => ours.has(f.split('.')[0]))) {
			try {
				rmSync(join(dir, file), {force: true});
			} catch {
				locked = true;
			}
		}

		if (!locked) {
			return;
		}

		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
	}
}

/** Closes the Explorer windows showing DIR (and no others), through the shell's own window list. */
function closeExplorerWindows(dir) {
	ps(`(New-Object -ComObject Shell.Application).Windows() | Where-Object { try { $_.Document.Folder.Self.Path -eq ${psQuote(dir)} } catch { $false } } | ForEach-Object { $_.Quit() }`);
}

// ---------------------------------------------------------------- the Claude Code CLI

/**
 * How to start `claude` without a shell: on Windows `claude` may be a native claude.exe, or npm's
 * claude.cmd shim, which only a shell can run; the shim's own target is used instead so the prompt
 * and the empty `--tools ""` argument reach the CLI as they are.
 */
export function resolveClaude() {
	if (process.platform !== 'win32') {
		return sh('claude', ['--version']) ? {command: 'claude', prefix: []} : undefined;
	}

	const found = sh('where.exe', ['claude']).split(/\r?\n/).filter(Boolean);
	const exe = found.find((p) => p.toLowerCase().endsWith('.exe'));
	if (exe) {
		return {command: exe, prefix: []};
	}

	for (const shim of found.filter((p) => /\.cmd$/i.test(p))) {
		const cli = join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
		if (existsSync(cli)) {
			return {command: process.execPath, prefix: [cli]};
		}
	}

	return undefined;
}

/** The Codex CLI: `codex` on macOS, the npm shim's codex.cmd (run through cmd) or a native codex.exe on Windows. */
/** The Antigravity CLI: `agy` (on Windows, its .exe or a .cmd shim). */
export function resolveAgy() {
	if (process.platform !== 'win32') {
		return sh('agy', ['--version']) ? {command: 'agy', prefix: []} : undefined;
	}

	const found = sh('where.exe', ['agy']).split(/\r?\n/).filter(Boolean);
	const exe = found.find((p) => p.toLowerCase().endsWith('.exe'));
	if (exe) {
		return {command: exe, prefix: []};
	}

	const shim = found.find((p) => /\.cmd$/i.test(p));
	return shim ? {command: 'cmd.exe', prefix: ['/d', '/s', '/c', shim]} : undefined;
}

/** BUA Dive (github.com/AliSharjeell/BUADive, Windows only): its installer puts buadive.exe in %LOCALAPPDATA%\\Programs\\BUA Dive. */
export function resolveBuaDive() {
	if (process.platform !== 'win32') {
		return undefined;
	}

	const exe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'BUA Dive', 'buadive.exe');
	return existsSync(exe) ? {command: exe, prefix: []} : undefined;
}

/**
 * What BUA Dive's `run` printed, as the answer to check: its Markdown trace (plan, actions, what it saw, its summary)
 * without the banner, which repeats the goal, so a job can't pass on words that were only in the prompt.
 */
export function buaDiveAnswer(stdout) {
	return stdout.split(/\r?\n/).filter((l) => !/^(Goal|Provider):|^- \*\*Goal\*\*:/.test(l) && !l.startsWith('=== BUA Dive Run')).join('\n');
}

export function resolveCodex() {
	if (process.platform !== 'win32') {
		return sh('codex', ['--version']) ? {command: 'codex', prefix: []} : undefined;
	}

	const found = sh('where.exe', ['codex']).split(/\r?\n/).filter(Boolean);
	const exe = found.find((p) => p.toLowerCase().endsWith('.exe'));
	if (exe) {
		return {command: exe, prefix: []};
	}

	const shim = found.find((p) => /\.cmd$/i.test(p));
	return shim ? {command: 'cmd.exe', prefix: ['/d', '/s', '/c', shim]} : undefined;
}
