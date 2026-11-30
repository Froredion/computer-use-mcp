// Compile the Swift perception helper (Accessibility tree, Vision OCR, pixel capture) into dist/bin.
// Needs swiftc (Xcode Command Line Tools: `xcode-select --install`). Without it, or on other
// platforms, the build still succeeds and the perception actions return an error saying why.
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {arch} from 'node:os';

if (process.platform !== 'darwin') {
	console.error('build-helper: not macOS, skipping perception-helper');
	process.exit(0);
}

try {
	execFileSync('xcrun', ['--find', 'swiftc'], {stdio: 'ignore'});
} catch {
	console.error('build-helper: swiftc not found, skipping perception-helper (install Xcode Command Line Tools for it)');
	process.exit(0);
}

mkdirSync('dist/bin', {recursive: true});
// SCScreenshotManager.captureImage(in:) needs macOS 15.2
execFileSync('xcrun', [
	'swiftc', '-O', '-swift-version', '5', '-target', `${arch() === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos15.2`,
	'helper/perception-helper.swift', '-o', 'dist/bin/perception-helper',
], {stdio: 'inherit'});
console.error('build-helper: built dist/bin/perception-helper');
