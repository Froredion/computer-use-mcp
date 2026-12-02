// Compile the native helpers into dist/bin. Without a compiler, or on other platforms, the build still
// succeeds: perception actions return an error saying why, and the overlay is simply not shown.
//
// macOS (swiftc, from Xcode Command Line Tools: `xcode-select --install`):
//   perception-helper      Accessibility tree, Vision OCR, pixel capture
//   overlay-helper         the on-screen overlay (agent cursor, click ripples, key HUD, step captions)
// Windows (the C# compiler that ships with .NET Framework 4.x in every Windows install; nothing to install):
//   perception-helper.exe  UI Automation tree, Windows.Media.Ocr, pixel capture
//   input-helper.exe       native input player: scan-code keys, relative mouse deltas, ms timing
//   overlay-helper.exe     the on-screen overlay
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync} from 'node:fs';
import {arch} from 'node:os';
import {join} from 'node:path';

function buildMac() {
	try {
		execFileSync('xcrun', ['--find', 'swiftc'], {stdio: 'ignore'});
	} catch {
		console.error('build-helper: swiftc not found, skipping perception-helper and overlay-helper (install Xcode Command Line Tools for them)');
		return;
	}

	mkdirSync('dist/bin', {recursive: true});
	const cpu = arch() === 'arm64' ? 'arm64' : 'x86_64';
	// SCScreenshotManager.captureImage(in:) needs macOS 15.2
	for (const name of ['perception-helper', 'overlay-helper']) {
		execFileSync('xcrun', [
			'swiftc',
			'-O',
			'-swift-version',
			'5',
			'-target',
			`${cpu}-apple-macos15.2`,
			`helper/${name}.swift`,
			'-o',
			`dist/bin/${name}`,
		], {stdio: 'inherit'});
		console.error(`build-helper: built dist/bin/${name}`);
	}
}

function buildWindows() {
	const windir = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
	const framework = ['Framework64', 'Framework']
		.map((dir) => join(windir, 'Microsoft.NET', dir, 'v4.0.30319'))
		.find((dir) => existsSync(join(dir, 'csc.exe')));
	if (!framework) {
		console.error('build-helper: the .NET Framework 4 C# compiler (csc.exe) was not found, skipping the Windows helpers');
		return;
	}

	// WinRT metadata for Windows.Media.Ocr and friends (Windows 10+)
	const winmd = join(windir, 'System32', 'WinMetadata');
	mkdirSync('dist/bin', {recursive: true});
	const refs = [
		join(framework, 'WPF', 'UIAutomationClient.dll'),
		join(framework, 'WPF', 'UIAutomationTypes.dll'),
		join(framework, 'WPF', 'WindowsBase.dll'),
		'System.Drawing.dll',
		'System.Web.Extensions.dll',
		join(framework, 'System.Runtime.WindowsRuntime.dll'),
		join(framework, 'System.Runtime.dll'),
		join(framework, 'System.Threading.Tasks.dll'),
		...['Foundation', 'Media', 'Graphics', 'Globalization', 'Storage', 'Security'].map((n) => join(winmd, `Windows.${n}.winmd`)),
	];
	execFileSync(join(framework, 'csc.exe'), [
		'/nologo',
		'/optimize+',
		'/platform:anycpu',
		'/out:dist\\bin\\perception-helper.exe',
		...refs.map((r) => `/r:${r}`),
		'helper\\perception-helper-win.cs',
	], {stdio: 'inherit'});
	console.error('build-helper: built dist/bin/perception-helper.exe');

	execFileSync(join(framework, 'csc.exe'), [
		'/nologo',
		'/optimize+',
		'/platform:anycpu',
		'/out:dist\\bin\\input-helper.exe',
		'/r:System.Web.Extensions.dll',
		'helper\\input-helper-win.cs',
	], {stdio: 'inherit'});
	console.error('build-helper: built dist/bin/input-helper.exe');

	execFileSync(join(framework, 'csc.exe'), [
		'/nologo',
		'/optimize+',
		'/platform:anycpu',
		'/target:winexe',
		'/out:dist\\bin\\overlay-helper.exe',
		'/r:System.Windows.Forms.dll',
		'/r:System.Drawing.dll',
		'/r:System.Web.Extensions.dll',
		'helper\\overlay-helper-win.cs',
	], {stdio: 'inherit'});
	console.error('build-helper: built dist/bin/overlay-helper.exe');
}

if (process.platform === 'darwin') {
	buildMac();
} else if (process.platform === 'win32') {
	buildWindows();
} else {
	console.error(`build-helper: no native helpers for ${process.platform}, skipping`);
}
