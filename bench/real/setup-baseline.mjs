#!/usr/bin/env node
// Builds the baseline for the real-screen benchmark: this repo as it was at the fork point
// (BASELINE_REF), i.e. the original screenshot-driven computer-use-mcp, into .bench-baseline/.
// Uses `git archive`, so it needs this repo's history (a normal clone, not a shallow one).
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, rmSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const baselineRef = '0c9d517';
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const dir = join(root, '.bench-baseline');
const main = join(dir, 'dist/main.js');
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, {cwd, stdio: 'inherit', shell: process.platform === 'win32'});

if (existsSync(main) && !process.argv.includes('--force')) {
	console.log(`Baseline already built: ${main} (--force to rebuild)`);
	process.exit(0);
}

rmSync(dir, {recursive: true, force: true});
mkdirSync(dir, {recursive: true});
console.log(`Extracting ${baselineRef} (the original computer-use-mcp before this fork) into .bench-baseline/`);
const tar = execFileSync('git', ['archive', '--format=tar', baselineRef], {cwd: root, maxBuffer: 256 * 1024 * 1024});
execFileSync('tar', ['-x', '-C', dir], {input: tar});
run('npm', ['ci', '--no-audit', '--no-fund'], dir);
run('npx', ['tsc', '--project', 'tsconfig.build.json'], dir);
console.log(`Baseline built: ${main}`);
