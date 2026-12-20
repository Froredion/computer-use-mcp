# Roblox Studio control for the first-person benchmark on Windows (studio.mjs calls it).
#   running                 prints 1 if Studio is running
#   quit                    kills Studio (the place is generated: nothing to save)
#   launch PLACE            opens PLACE in the newest installed Studio
#   front                   brings Studio's main window to the front and maximizes it
#   play                    presses F5 (Play), only if Studio is in front
#   click                   left-clicks the centre of Studio's window, only if Studio is in front
#   nudge DX DY             one relative mouse move (what a game reading raw input sees)
#   fg                      the foreground window's process name
#   ratio                   physical pixels per logical pixel on the primary display
# Keys and clicks are refused (exit 3) unless Studio is the foreground window: this may run on a
# machine with other people's windows open, and input must never land in them.
param([string]$Command, [string]$A, [string]$B)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CuWin {
	[StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Explicit)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }
	[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
	[DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
	[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
	[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
	[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
	[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
	[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
	[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
	[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
	[DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
	[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
	[DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
	[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool on);
	[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
	static void Send(INPUT i) { SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT))); }
	public static void Move(int dx, int dy) { var i = new INPUT { type = 0 }; i.mi.dx = dx; i.mi.dy = dy; i.mi.dwFlags = 0x0001; Send(i); }
	public static void Button(bool down) { var i = new INPUT { type = 0 }; i.mi.dwFlags = down ? 0x0002u : 0x0004u; Send(i); }
	public static void Key(ushort vk, bool down) { var i = new INPUT { type = 1 }; i.ki.wVk = vk; i.ki.dwFlags = down ? 0u : 0x0002u; Send(i); }
}
'@
[void][CuWin]::SetProcessDPIAware()

function Studio { Get-Process RobloxStudioBeta -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }

function AssertFront {
	$s = Studio
	$pid2 = 0
	[void][CuWin]::GetWindowThreadProcessId([CuWin]::GetForegroundWindow(), [ref]$pid2)
	if (-not $s -or $pid2 -ne $s.Id) {
		Write-Output "refused: Roblox Studio is not the foreground window"
		exit 3
	}
	return $s
}

switch ($Command) {
	'running' { if (Get-Process RobloxStudioBeta -ErrorAction SilentlyContinue) { '1' } }
	'quit' { Get-Process RobloxStudioBeta -ErrorAction SilentlyContinue | Stop-Process -Force }
	'launch' {
		$exe = Get-ChildItem "$env:LOCALAPPDATA\Roblox\Versions" -Recurse -Filter RobloxStudioBeta.exe | Sort-Object LastWriteTime -Descending | Select-Object -First 1
		Start-Process -FilePath $exe.FullName -ArgumentList @('-task', 'EditFile', '-localPlaceFile', "`"$A`"")
	}
	'front' {
		$s = Studio
		if (-not $s) { 'no window'; exit 2 }
		# Windows only lets a process take the foreground right after input: a bare Alt press allows it
		[CuWin]::Key(0x12, $true); [CuWin]::Key(0x12, $false)
		[void][CuWin]::ShowWindow($s.MainWindowHandle, 3)
		# Attach to the foreground window's input queue so Windows lets the foreground change hands
		$fgPid = 0
		$fgThread = [CuWin]::GetWindowThreadProcessId([CuWin]::GetForegroundWindow(), [ref]$fgPid)
		$me = [CuWin]::GetCurrentThreadId()
		$attached = $fgThread -ne 0 -and $fgThread -ne $me -and [CuWin]::AttachThreadInput($me, $fgThread, $true)
		[void][CuWin]::SetForegroundWindow($s.MainWindowHandle)
		if ($attached) { [void][CuWin]::AttachThreadInput($me, $fgThread, $false) }
		Start-Sleep -Milliseconds 300
		AssertFront | Out-Null
		'ok'
	}
	'play' { AssertFront | Out-Null; [CuWin]::Key(0x74, $true); Start-Sleep -Milliseconds 50; [CuWin]::Key(0x74, $false); 'ok' }
	'click' {
		$s = AssertFront
		$r = New-Object CuWin+RECT
		[void][CuWin]::GetWindowRect($s.MainWindowHandle, [ref]$r)
		$p = New-Object CuWin+POINT
		$p.X = [int](($r.Left + $r.Right) / 2); $p.Y = [int](($r.Top + $r.Bottom) / 2)
		# Only click if the window at that point is Studio's: another app's dialog may sit on top
		$under = 0
		[void][CuWin]::GetWindowThreadProcessId([CuWin]::WindowFromPoint($p), [ref]$under)
		if ($under -ne $s.Id) {
			$other = (Get-Process -Id $under -ErrorAction SilentlyContinue).ProcessName
			Write-Output "refused: a window of $other covers the centre of Studio's window"
			exit 3
		}

		[void][CuWin]::SetCursorPos($p.X, $p.Y)
		Start-Sleep -Milliseconds 100
		[CuWin]::Button($true); Start-Sleep -Milliseconds 60; [CuWin]::Button($false)
		'ok'
	}
	'fg' {
		$fgPid = 0
		[void][CuWin]::GetWindowThreadProcessId([CuWin]::GetForegroundWindow(), [ref]$fgPid)
		(Get-Process -Id $fgPid -ErrorAction SilentlyContinue).ProcessName
	}
	'nudge' { [CuWin]::Move([int]$A, [int]$B); 'ok' }
	'ratio' {
		Add-Type -AssemblyName System.Windows.Forms
		[System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
	}
	default { "unknown command $Command"; exit 2 }
}
