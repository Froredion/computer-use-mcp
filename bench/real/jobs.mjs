// The real-screen benchmark's jobs, one set per OS. Each job knows how to give its app a clean start
// (open), close it again (quit), whether someone else is using it (inUse: the bench quits apps between
// runs, so it won't start while one of yours is open), and how to check the result by script (check).
// run.mjs picks the set for the platform it runs on; the four jobs match one for one across systems.
import {execFileSync} from 'node:child_process';
import {
	existsSync, readdirSync, readFileSync, rmSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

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
				quit: () => kill('Notepad'),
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
		],
	};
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
