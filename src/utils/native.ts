import {execFile} from 'node:child_process';
import {
	existsSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

/*
 * Working with apps directly instead of through their GUI: open a URL, file or app; read and write
 * the clipboard; and run an AppleScript/JXA or PowerShell script. Research on GUI agents
 * (UFO2, CoAct-1) found that mixing such calls into GUI work cuts steps by half or more: "open
 * Calculator" is one call instead of a Spotlight search, and a long text goes in with one paste
 * instead of being typed key by key.
 *
 * macOS uses open, pbcopy/pbpaste and osascript; Windows uses PowerShell (Start-Process, the Start
 * menu's app list, Get-/Set-Clipboard). Values are passed through files or environment variables,
 * never spliced into a command line, so nothing in them is interpreted by a shell.
 */

export const appScriptsEnv = 'COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS';
export const maxOutputChars = 4000;

/**
 * On unless COMPUTER_USE_MCP_ALLOW_APP_SCRIPTS is 0/false/no/off. A script has the account's full
 * access, but so does the rest of this tool (it can open a terminal and type), so an opt-in protected
 * little and got in the way; a server that should be limited to the GUI can still turn it off.
 */
export function appScriptsAllowed(): boolean {
	return !/^(0|false|no|off)$/i.test((process.env[appScriptsEnv] ?? '').trim());
}

type Run = {stdout: string; stderr: string};

async function run(file: string, args: string[], opts: {input?: string; env?: Record<string, string>; timeoutMs?: number} = {}): Promise<Run> {
	return new Promise((resolve, reject) => {
		const child = execFile(file, args, {
			timeout: opts.timeoutMs ?? 15_000,
			maxBuffer: 8 * 1024 * 1024,
			encoding: 'utf8',
			env: {...process.env, ...opts.env},
			windowsHide: true,
		}, (error, stdout, stderr) => {
			if (error) {
				const detail = (stderr || stdout || '').trim().split('\n').slice(-3).join(' ');
				const timedOut = (error as {killed?: boolean}).killed ? ` (timed out after ${Math.round((opts.timeoutMs ?? 15_000) / 1000)} s)` : '';
				reject(new Error(`${detail || error.message}${timedOut}`));
				return;
			}

			resolve({stdout, stderr});
		});
		if (opts.input !== undefined) {
			child.stdin?.end(opts.input);
		}
	});
}

const powershell = async (script: string, env: Record<string, string> = {}, timeoutMs = 15_000) => run(
	'powershell.exe',
	['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; ${script}`],
	{env, timeoutMs},
);

/** A temp file holding `text`, removed by the returned cleanup. */
function tempFile(name: string, text: string, bom = false): {path: string; done: () => void} {
	const dir = mkdtempSync(join(tmpdir(), 'cu-native-'));
	const path = join(dir, name);
	writeFileSync(path, bom ? `${String.fromCodePoint(0xFE_FF)}${text}` : text, 'utf8');
	return {
		path, done() {
			rmSync(dir, {recursive: true, force: true});
		},
	};
}

// --- open ---

export type OpenKind = 'url' | 'path' | 'app';

/** What `target` is: a URL ("https://…", "mailto:…"), a path that exists or looks like one, or an app name. */
export function openKind(target: string, exists: (path: string) => boolean = existsSync): OpenKind {
	const t = target.trim();
	if (/^[a-z][\w+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) {
		return 'url';
	}

	if (/^www\.\S+\.\S+$/i.test(t)) {
		return 'url';
	}

	if (/^[~/\\.]|^[a-z]:[\\/]/i.test(t) || exists(t)) {
		return 'path';
	}

	return 'app';
}

/** Open a URL, file, folder or app (by name), optionally with a given app. Returns what was opened and how. */
export async function openTarget(target: string, withApp?: string): Promise<{opened: string; kind: OpenKind; with?: string}> {
	const t = target.trim();
	if (!t) {
		throw new Error('open needs text: a URL, a file or folder path, or an app name');
	}

	const kind = openKind(t);
	const value = kind === 'url' && /^www\./i.test(t) ? `https://${t}` : t;
	if (process.platform === 'darwin') {
		const args = kind === 'app' ? ['-a', value] : [...(withApp ? ['-a', withApp] : []), value];
		await run('open', args).catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(kind === 'app' ? `No app named "${value}" could be opened: ${message}` : `Couldn't open ${value}: ${message}`);
		});
		return {opened: value, kind, ...(withApp && kind !== 'app' ? {with: withApp} : {})};
	}

	if (process.platform === 'win32') {
		// Apps are found by name in the Start menu's list (what typing the name into Start finds), exact name first
		const findApp = `function Find-App($name) {
			$apps = @(Get-StartApps)
			$hit = $apps | Where-Object { $_.Name -eq $name } | Select-Object -First 1
			if (-not $hit) { $hit = $apps | Where-Object { $_.Name -like "$name*" } | Sort-Object { $_.Name.Length } | Select-Object -First 1 }
			if (-not $hit) { $hit = $apps | Where-Object { $_.Name -like "*$name*" } | Sort-Object { $_.Name.Length } | Select-Object -First 1 }
			if (-not $hit) { throw "No app named '$name' in the Start menu" }
			return $hit
		}`;
		const script = kind === 'app'
			? `${findApp}; $a = Find-App $env:CU_TARGET; Start-Process ("shell:AppsFolder\\" + $a.AppID); Write-Output $a.Name`
			: (withApp
				? `${findApp}; $a = Find-App $env:CU_WITH; Start-Process -FilePath ("shell:AppsFolder\\" + $a.AppID) -ArgumentList ('"' + $env:CU_TARGET + '"'); Write-Output $a.Name`
				: 'Start-Process -FilePath $env:CU_TARGET; Write-Output $env:CU_TARGET');
		const {stdout} = await powershell(script, {CU_TARGET: value, CU_WITH: withApp ?? ''}).catch((error: unknown) => {
			throw new Error(`Couldn't open ${value}: ${error instanceof Error ? error.message : String(error)}`);
		});
		const name = stdout.trim().split('\n').pop()?.trim() ?? value;
		return {opened: kind === 'app' ? name : value, kind, ...(withApp && kind !== 'app' ? {with: name} : {})};
	}

	await run('xdg-open', [value]);
	return {opened: value, kind};
}

// --- clipboard ---

export async function clipboardGet(): Promise<string> {
	if (process.platform === 'darwin') {
		return (await run('pbpaste', [], {env: {LANG: 'en_US.UTF-8'}})).stdout;
	}

	if (process.platform === 'win32') {
		const {stdout} = await powershell('$t = Get-Clipboard -Raw; if ($null -ne $t) { [Console]::Out.Write($t) }');
		return stdout;
	}

	return (await run('xclip', ['-selection', 'clipboard', '-o'])).stdout;
}

export async function clipboardSet(text: string): Promise<void> {
	if (process.platform === 'darwin') {
		await run('pbcopy', [], {input: text, env: {LANG: 'en_US.UTF-8'}});
		return;
	}

	if (process.platform === 'win32') {
		// Through a UTF-8 file, so any text (quotes, newlines, non-Latin) arrives exactly
		const file = tempFile('clip.txt', text);
		try {
			await powershell(text === '' ? 'Set-Clipboard -Value $null' : 'Set-Clipboard -Value ([IO.File]::ReadAllText($env:CU_FILE, [Text.Encoding]::UTF8))', {CU_FILE: file.path});
		} finally {
			file.done();
		}

		return;
	}

	await run('xclip', ['-selection', 'clipboard'], {input: text});
}

// --- app scripts ---

/**
 * macOS asks once per app before a process may script it ("node wants access to control TextEdit"),
 * and osascript waits on that dialog; once denied, scripting that app fails with error -1743.
 */
export function explainAppleEvents(error: unknown): Error {
	const message = error instanceof Error ? error.message : String(error);
	if (/-1743|not authori[sz]ed to send apple events/i.test(message)) {
		return new Error(`macOS doesn't allow this server to control that app. Allow it in System Settings > Privacy & Security > Automation (under the app that runs this server, e.g. Terminal or Claude), then run again. (${message})`);
	}

	if (message.includes('timed out')) {
		return new Error(`The script didn't finish in time. If this is the first script for that app, macOS is probably asking on screen whether to let this server control it ("… wants access to control …"); someone has to answer, then run again. (${message})`);
	}

	return error instanceof Error ? error : new Error(message);
}

export type ScriptLanguage = 'applescript' | 'jxa' | 'powershell';

export function defaultLanguage(platform = process.platform): ScriptLanguage {
	return platform === 'win32' ? 'powershell' : 'applescript';
}

/** Run an AppleScript/JXA (macOS) or PowerShell (Windows) script and return its output, unless turned off (appScriptsAllowed). */
export async function appScript(code: string, language: ScriptLanguage = defaultLanguage(), timeoutMs = 30_000): Promise<{output: string; truncated?: true}> {
	if (!appScriptsAllowed()) {
		throw new Error(`app_script is turned off on this server (${appScriptsEnv}=${process.env[appScriptsEnv]}). Do the job through the GUI instead.`);
	}

	let stdout: string;
	if (language === 'powershell') {
		if (process.platform !== 'win32') {
			throw new Error('powershell scripts run on Windows only; use applescript or jxa on macOS');
		}

		const file = tempFile('script.ps1', code, true);
		try {
			({stdout} = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file.path], {timeoutMs}));
		} finally {
			file.done();
		}
	} else {
		if (process.platform !== 'darwin') {
			throw new Error(`${language} runs on macOS only; use powershell on Windows`);
		}

		try {
			({stdout} = await run('osascript', ['-l', language === 'jxa' ? 'JavaScript' : 'AppleScript', '-'], {input: code, timeoutMs}));
		} catch (error) {
			throw explainAppleEvents(error);
		}
	}

	const output = stdout.replace(/\r?\n$/, '');
	return output.length > maxOutputChars ? {output: `${output.slice(0, maxOutputChars)}…`, truncated: true} : {output};
}
