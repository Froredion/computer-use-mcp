// Compile the Swift helpers into dist/bin:
//   perception-helper  Accessibility tree, Vision OCR, pixel capture
//   overlay-helper     the on-screen overlay (agent cursor, click ripples, key HUD, step captions)
// Needs swiftc (Xcode Command Line Tools: `xcode-select --install`). Without it, or on other
// platforms, the build still succeeds: perception actions return an error saying why, and the
// overlay is simply not shown.
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {arch} from 'node:os';

if (process.platform !== 'darwin') {
	console.error('build-helper: not macOS, skipping perception-helper and overlay-helper');
	process.exit(0);
}

try {
	execFileSync('xcrun', ['--find', 'swiftc'], {stdio: 'ignore'});
} catch {
	console.error('build-helper: swiftc not found, skipping perception-helper and overlay-helper (install Xcode Command Line Tools for them)');
	process.exit(0);
}

mkdirSync('dist/bin', {recursive: true});
const cpu = arch() === 'arm64' ? 'arm64' : 'x86_64';
// SCScreenshotManager.captureImage(in:) needs macOS 15.2
for (const name of ['perception-helper', 'overlay-helper']) {
	execFileSync('xcrun', [
		'swiftc', '-O', '-swift-version', '5', '-target', `${cpu}-apple-macos15.2`,
		`helper/${name}.swift`, '-o', `dist/bin/${name}`,
	], {stdio: 'inherit'});
	console.error(`build-helper: built dist/bin/${name}`);
}
