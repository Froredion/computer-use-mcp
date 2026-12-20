/*
 * Input for game loops: relative mouse motion (turns a captured camera) and key down/up, sent fast
 * enough to steer every frame. macOS goes through the perception helper's `input` command (one
 * long-lived process, well under a millisecond a call, where a process per move costs ~60 ms);
 * Windows through the input helper's player (SendInput with scan codes, which games read); other
 * platforms through nut-js.
 */
import {keyboard} from '@nut-tree-fork/nut-js';
import {macKeyCode} from './macKeyCodes.js';
import {helperCall} from './perceptionHelper.js';
import {moveRelative} from './pointer.js';
import {playWinEvents, winNativeInput} from './sequenceWin.js';
import {winKeyCode} from './winKeyCodes.js';
import {toKeys} from './xdotoolStringToKeys.js';

const mac = () => process.platform === 'darwin' && !process.env.COMPUTER_USE_MCP_NO_NATIVE_INPUT;

/** Turn by raw mouse counts (+dx right, +dy down). */
export async function turn(dx: number, dy: number): Promise<void> {
	if (dx === 0 && dy === 0) {
		return;
	}

	if (mac()) {
		await helperCall('input', {ops: [['rel', Math.round(dx), Math.round(dy)]]});
		return;
	}

	if (winNativeInput()) {
		await playWinEvents([[0, 'r', Math.round(dx), Math.round(dy)]], 0);
		return;
	}

	await moveRelative(dx, dy, {fast: true});
}

/** Press (down) or release a single key by name: "w", "e", "shift", "space"... */
export async function gameKey(name: string, down: boolean): Promise<void> {
	const keys = toKeys(name);
	if (keys.length !== 1) {
		throw new Error(`One key at a time for a game loop, not "${name}"`);
	}

	const key = keys[0]!;
	if (mac()) {
		const code = macKeyCode(key);
		if (code === undefined) {
			throw new Error(`No macOS key code for "${name}"`);
		}

		await helperCall('input', {ops: [['key', code, down]]});
		return;
	}

	if (winNativeInput()) {
		const code = winKeyCode(key);
		if (!code) {
			throw new Error(`No Windows key code for "${name}"`);
		}

		// keep: held across calls on purpose; the loop releases it itself (and on any error)
		await playWinEvents([[0, 'k', code[0], code[1], code[2], down]], 0, [code], [], true);
		return;
	}

	await (down ? keyboard.pressKey(key) : keyboard.releaseKey(key));
}
