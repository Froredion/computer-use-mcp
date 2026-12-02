# Run computer-use-mcp as administrator on Windows, for Claude Code.
#
# Windows only lets a process read and send input to windows at its own privilege level, so a server
# started by a normal Claude Code can't focus, type into or read an app running as administrator (an
# admin PowerShell, an installer, Task Manager), and while one is in front it blocks input to all apps.
# This runs the server elevated, whatever starts Claude Code:
#
#   - an elevated scheduled task, started at logon in your desktop session, runs the server over HTTP
#     on 127.0.0.1 only, hidden, restarted if it stops;
#   - every request must carry a random token (MCP_HTTP_TOKEN), kept in a file only you and
#     administrators can read, so other users and processes elsewhere can't drive it;
#   - Claude Code's user-scope "computer-use-mcp" server is pointed at it with that token.
#
# Note what this grants: any program running as you that reads the token can drive admin windows
# through the server. Uninstall to go back to the normal, unelevated server.
#
# Run from an elevated PowerShell (or an SSH session of an administrator), after `npm run build`:
#   powershell -ExecutionPolicy Bypass -File scripts\windows-elevated.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\windows-elevated.ps1 -Uninstall

param(
	[int]$Port = 39237,
	[switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$taskName = 'computer-use-mcp (elevated)'
$repo = Split-Path -Parent $PSScriptRoot
$main = Join-Path $repo 'dist\main.js'
$state = Join-Path $env:LOCALAPPDATA 'computer-use-mcp'
$tokenFile = Join-Path $state 'http-token'
$launcher = Join-Path $state 'run-elevated.cmd'
$log = Join-Path $state 'elevated.log'
$node = (Get-Command node -ErrorAction Stop).Source
$claude = (Get-Command claude -ErrorAction SilentlyContinue).Source

$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) { throw 'Run this from an elevated PowerShell (Run as administrator).' }

function Register-Claude([string[]]$addArgs) {
	if (-not $claude) { Write-Host 'Claude Code (claude) not found on PATH; register the server yourself.'; return }
	& $claude mcp remove computer-use-mcp -s user 2>$null | Out-Null
	# Its output can echo the header, which holds the token: keep it off the console
	& $claude mcp add --scope user @addArgs | Out-Null
	if ($LASTEXITCODE -ne 0) { throw 'claude mcp add failed' }
	$status = & $claude mcp get computer-use-mcp 2>$null | Select-String -Pattern 'Status:' | Select-Object -First 1
	Write-Host "Claude Code: computer-use-mcp $($status.Line.Trim())"
}

if ($Uninstall) {
	Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
	Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
	Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$main*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
	Remove-Item $launcher, $tokenFile -ErrorAction SilentlyContinue
	Register-Claude @('computer-use-mcp', '--', $node, $main)
	Write-Host 'Uninstalled: Claude Code runs computer-use-mcp unelevated again.'
	return
}

if (-not (Test-Path $main)) { throw "$main is missing; run npm run build first." }
New-Item -ItemType Directory -Force $state | Out-Null

# The token: random, readable only by you, SYSTEM and administrators
if (-not (Test-Path $tokenFile)) {
	$bytes = New-Object byte[] 32
	[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
	[IO.File]::WriteAllText($tokenFile, ([Convert]::ToBase64String($bytes) -replace '[+/=]', ''))
}
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($who in @([Security.Principal.WindowsIdentity]::GetCurrent().Name, 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators')) {
	$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($who, 'FullControl', 'Allow')))
}
Set-Acl $tokenFile $acl
$token = (Get-Content $tokenFile -Raw).Trim()

# The task runs this: the server over HTTP on loopback, with the token, logging to a file
@"
@echo off
set MCP_TRANSPORT=http
set HOST=127.0.0.1
set PORT=$Port
set /p MCP_HTTP_TOKEN=<"$tokenFile"
"$node" "$main" >> "$log" 2>&1
"@ | Set-Content -Encoding ASCII $launcher

$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless cmd.exe /c `"$launcher`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
	-RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -MultipleInstances IgnoreNew
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -like "*$main*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName $taskName

# Wait for it to answer
$url = "http://127.0.0.1:$Port/mcp"
$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
	Start-Sleep -Milliseconds 250
	try {
		$body = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"setup","version":"1"}}}'
		$r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri $url -Body $body -ContentType 'application/json' -Headers @{ Authorization = "Bearer $token"; Accept = 'application/json, text/event-stream' }
		$ok = $r.StatusCode -eq 200
	} catch { }
}
if (-not $ok) { throw "The elevated server didn't answer on $url; see $log" }

Register-Claude @('--transport', 'http', 'computer-use-mcp', $url, '--header', "Authorization: Bearer $token")
Write-Host "Installed: Claude Code's computer-use-mcp now talks to the elevated server at $url (task '$taskName', log $log)."
