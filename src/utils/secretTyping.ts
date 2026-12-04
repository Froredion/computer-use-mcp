import {spawn} from 'node:child_process';

/*
 * type_secret: types a login a VM panel staged on this machine's local agent into an app's own sign-in window,
 * without the value ever reaching the model. The model clicks the field; this checks the foreground window belongs to
 * the app (its program's name, and an Authenticode signature by the app's maker), takes the value from the agent on
 * 127.0.0.1, and types it with SendInput, stopping the moment focus leaves that window. The answer says only whether it
 * typed, never what.
 */

/** What each service's value may be typed into: the program's file name and who must have signed it. */
export const SECRET_TARGETS = {
	roblox: {programs: ['RobloxStudioBeta.exe'], signer: 'Roblox Corporation', app: 'Roblox Studio'},
} as const;

export type SecretService = keyof typeof SECRET_TARGETS;
export type SecretField = 'username' | 'password';

/** The panel agent on this machine (install.ps1 runs it on 127.0.0.1:45711). SB_AGENT_URL is the older name. */
const AGENT_URL = process.env.COMPUTER_USE_MCP_SECRET_AGENT_URL || process.env.SB_AGENT_URL || 'http://127.0.0.1:45711';

// Checks the foreground window (and with CU_MODE=type, types standard input into it, one UTF-16 unit at a time,
// re-checking the window before each). Prints one JSON line. The value only ever arrives on standard input.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SbSecretInput {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static bool TypeUnit(char c) {
    INPUT[] inputs = new INPUT[2];
    for (int i = 0; i < 2; i++) {
      inputs[i].type = 1;
      inputs[i].u.ki.wScan = c;
      inputs[i].u.ki.dwFlags = 0x0004u | (i == 1 ? 0x0002u : 0u);
    }
    return SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT))) == 2;
  }
}
'@
function Answer($ok, $reason) { [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ ok = $ok; reason = $reason })); exit 0 }
$hwnd = [SbSecretInput]::GetForegroundWindow()
if ($hwnd -eq [IntPtr]::Zero) { Answer $false 'No window is in the foreground (is the desktop locked, or nobody signed in?).' }
[uint32]$procId = 0
[void][SbSecretInput]::GetWindowThreadProcessId($hwnd, [ref]$procId)
$path = $null
try { $path = (Get-Process -Id $procId).Path } catch {}
if (-not $path) { Answer $false 'The foreground window belongs to a program whose path cannot be read.' }
$name = [IO.Path]::GetFileName($path)
$allowed = $env:CU_PROGRAMS -split '\|'
if (-not ($allowed | Where-Object { $_ -ieq $name })) { Answer $false ('The foreground window is ' + $name + ', not ' + $env:CU_APP + '. Click the field in ' + $env:CU_APP + '''s sign-in window first.') }
$signature = Get-AuthenticodeSignature -LiteralPath $path
$subject = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { '' }
if ($signature.Status -ne 'Valid' -or $subject -notmatch ('(^|, )O=' + [regex]::Escape($env:CU_SIGNER) + '(,|$)')) { Answer $false ($name + ' is not validly signed by ' + $env:CU_SIGNER + '.') }
if ($env:CU_MODE -ne 'type') { Answer $true 'ready' }
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$value = [Console]::In.ReadToEnd()
$typed = 0
foreach ($unit in $value.ToCharArray()) {
  if ([SbSecretInput]::GetForegroundWindow() -ne $hwnd) { Answer $false ('Focus left the window after ' + $typed + ' characters; nothing more was typed. Clear the field and try again.') }
  if (-not [SbSecretInput]::TypeUnit($unit)) { Answer $false ('Windows refused the key presses after ' + $typed + ' characters (a window of a program run as administrator, or a secure desktop?).') }
  $typed++
  Start-Sleep -Milliseconds 12
}
Answer $true 'typed'
`;

const ENCODED_SCRIPT = Buffer.from(SCRIPT, 'utf16le').toString('base64');

type ScriptAnswer = {ok: boolean; reason: string};

async function runScript(service: SecretService, mode: 'check' | 'type', input = ''): Promise<ScriptAnswer> {
	const target = SECRET_TARGETS[service];
	return new Promise((resolve, reject) => {
		const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED_SCRIPT], {
			env: {
				...process.env, CU_MODE: mode, CU_PROGRAMS: target.programs.join('|'), CU_SIGNER: target.signer, CU_APP: target.app,
			},
			windowsHide: true,
		});
		let stdout = '';
		let stderr = '';
		const timer = setTimeout(() => child.kill(), 60_000);
		child.stdout.on('data', (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on('data', (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on('error', (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', () => {
			clearTimeout(timer);
			const line = stdout.trim().split(/\r?\n/).pop() ?? '';
			try {
				resolve(JSON.parse(line) as ScriptAnswer);
			} catch {
				// Never echo stdin; stderr is PowerShell's own errors, which can't hold the value.
				reject(new Error(`The typing helper failed: ${stderr.replace(/\s+/g, ' ').trim().slice(0, 300) || 'no answer'}`));
			}
		});
		child.stdin.on('error', () => undefined);
		child.stdin.end(input, 'utf8');
	});
}

/** Takes one field of the staged login from the agent; the value stays inside this process. */
async function takeFromAgent(service: SecretService, field: SecretField): Promise<string> {
	let response: Response;
	try {
		response = await fetch(`${AGENT_URL}/api/sign-ins/take`, {
			method: 'POST',
			headers: {'Content-Type': 'application/json'},
			body: JSON.stringify({service, field}),
		});
	} catch {
		throw new Error(`The panel agent on this VM (${AGENT_URL}) didn't answer.`);
	}

	const answer = await response.json().catch(() => null) as {data?: {value?: unknown}; error?: {message?: unknown} | string} | null;
	const value = answer?.data?.value;
	if (response.ok && typeof value === 'string') {
		return value;
	}

	const error = answer?.error;
	const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : null;
	if (response.status === 404) {
		throw new Error('This VM\'s panel agent is too old for type_secret; press Update agent on its card in the panel.');
	}

	throw new Error(message ?? `The panel agent refused (HTTP ${response.status}).`);
}

/**
 * Types one field of the login staged for `service` into the focused field of that app's window. Checks the window
 * before taking the value, so a wrong window doesn't use up one of the agent's takes.
 */
export async function typeSecret(service: SecretService, field: SecretField): Promise<{typed: boolean; message: string}> {
	if (process.platform !== 'win32') {
		throw new Error('type_secret works on Windows VMs only.');
	}

	const check = await runScript(service, 'check');
	if (!check.ok) {
		return {typed: false, message: check.reason};
	}

	const value = await takeFromAgent(service, field);
	const result = await runScript(service, 'type', value);
	const {app} = SECRET_TARGETS[service];
	return result.ok
		? {typed: true, message: `Typed the ${field} into ${app}. Take a screenshot to check the form; the value is never shown.`}
		: {typed: false, message: result.reason};
}
