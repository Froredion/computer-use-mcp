import {mouse, Point, Button} from '@nut-tree-fork/nut-js';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {playWinEvents, winNativeInput, type WinEvent} from './sequenceWin.js';

export type DragButton = 'left' | 'right' | 'middle';
export type XY = {x: number; y: number};

/** Pause after pressing and before releasing, so games that poll input per frame see the button held. */
const holdMs = 80;
/** Roughly one frame at 60fps between drag steps. */
const stepMs = 16;
const frameStepMs = stepMs;

/** Ease in-out over t in [0, 1], so moves start and end slowly like a hand would. */
export function easeInOut(t: number): number {
	return t < 0.5 ? 2 * t * t : 1 - ((((-2 * t) + 2) ** 2) / 2);
}

/**
 * Points along an eased path from `from` to `to`, excluding `from` and ending exactly on `to`.
 *
 * Many small steps rather than one jump: apps that read per-frame input (games, canvas editors,
 * drag detectors with a movement threshold) otherwise see the press and the whole move in the
 * same frame, and treat the drag as a click or ignore it.
 */
export function dragPath(from: XY, to: XY, steps?: number): XY[] {
	const distance = Math.hypot(to.x - from.x, to.y - from.y);
	const count = steps ?? Math.min(60, Math.max(10, Math.round(distance / 15)));
	const points: XY[] = [];
	for (let i = 1; i <= count; i++) {
		const e = easeInOut(i / count);
		points.push({
			x: Math.round(from.x + ((to.x - from.x) * e)),
			y: Math.round(from.y + ((to.y - from.y) * e)),
		});
	}

	return points;
}

/** Splits a relative move into steps whose deltas sum exactly to (dx, dy). */
export function relativeSteps(dx: number, dy: number, steps?: number): XY[] {
	const count = steps ?? Math.min(60, Math.max(1, Math.round(Math.hypot(dx, dy) / 15)));
	const deltas: XY[] = [];
	let doneX = 0;
	let doneY = 0;
	for (let i = 1; i <= count; i++) {
		const x = Math.round((dx * i) / count);
		const y = Math.round((dy * i) / count);
		deltas.push({x: x - doneX, y: y - doneY});
		doneX = x;
		doneY = y;
	}

	return deltas;
}

const sleep = async (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, ms);
});

/**
 * macOS: post CGEvents directly so each drag/move event carries a real mouse delta.
 *
 * nut-js only warps the cursor and leaves the delta fields at 0. Roblox and most other 3D apps
 * turn the camera from the delta, not the position, so without this a right-drag moves the
 * cursor but not the camera, and in mouse-lock / first person nothing happens at all.
 *
 * Runs as JavaScript for Automation, piped over stdin, so there is nothing to compile or ship.
 * Ops: [type, ...] where type is
 *   ['down', button, x, y] | ['up', button, x, y] | ['move', x, y, dx, dy] | ['sleep', ms]
 * 'move' becomes a drag event for whichever button is held, else a plain mouse-moved event.
 */
const macScript = `
ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run(argv) {
	const ops = JSON.parse(argv[0]);
	const B = {left: 0, right: 1, middle: 2};
	const DOWN = {left: 1, right: 3, middle: 25};
	const UP = {left: 2, right: 4, middle: 26};
	const DRAG = {left: 6, right: 7, middle: 27};
	const held = {left: false, right: false, middle: false};
	for (const b of Object.keys(B)) held[b] = $.CGEventSourceButtonState(1, B[b]);
	const post = (type, button, x, y, dx, dy) => {
		const e = $.CGEventCreateMouseEvent(null, type, $.CGPointMake(x, y), B[button]);
		$.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaX, dx);
		$.CGEventSetIntegerValueField(e, $.kCGMouseEventDeltaY, dy);
		$.CGEventPost($.kCGHIDEventTap, e);
	};
	for (const op of ops) {
		if (op[0] === 'sleep') $.NSThread.sleepForTimeInterval(op[1] / 1000);
		else if (op[0] === 'down') { post(DOWN[op[1]], op[1], op[2], op[3], 0, 0); held[op[1]] = true; }
		else if (op[0] === 'up') { post(UP[op[1]], op[1], op[2], op[3], 0, 0); held[op[1]] = false; }
		else if (op[0] === 'move') {
			const b = ['left', 'right', 'middle'].find((k) => held[k]);
			post(b ? DRAG[b] : 5, b || 'left', op[1], op[2], op[3], op[4]);
		}
	}
	return 'ok';
}
`;

type MacOp = ['down' | 'up', DragButton, number, number] | ['move', number, number, number, number] | ['sleep', number];

function runMac(ops: MacOp[]): void {
	execFileSync('osascript', ['-l', 'JavaScript', '-', JSON.stringify(ops)], {
		input: macScript,
		stdio: ['pipe', 'ignore', 'pipe'],
		timeout: 60_000,
	});
}

const nutButton: Record<DragButton, Button> = {
	left: Button.LEFT,
	right: Button.RIGHT,
	middle: Button.MIDDLE,
};

/** Set COMPUTER_USE_MCP_NO_NATIVE_INPUT=1 to force the portable nut-js path (e.g. to compare). */
const macNativeInput = () => process.platform === 'darwin' && !process.env.COMPUTER_USE_MCP_NO_NATIVE_INPUT;

/** Press `button` at `from`, move there in steps, release at `to`. Logical screen coordinates. */
export async function drag(button: DragButton, from: XY, to: XY): Promise<void> {
	const path = dragPath(from, to);

	if (macNativeInput()) {
		const ops: MacOp[] = [['move', from.x, from.y, 0, 0], ['sleep', 30], ['down', button, from.x, from.y], ['sleep', holdMs]];
		let previous = from;
		for (const p of path) {
			ops.push(['move', p.x, p.y, p.x - previous.x, p.y - previous.y], ['sleep', stepMs]);
			previous = p;
		}

		ops.push(['sleep', holdMs], ['up', button, to.x, to.y]);
		runMac(ops);
		return;
	}

	if (winNativeInput()) {
		// Relative motion with real deltas, so a 3D viewport's camera turns (see sequenceWin.ts)
		const steps = path.length;
		const down = 30;
		const events: WinEvent[] = [[0, 'm', 0, from.x, from.y, 0], [1, 'm', 0, from.x, from.y, 1], [down, 'b', button, true, 1], [down + holdMs, 'm', 1, to.x, to.y, 0]];
		for (let i = 1; i <= steps; i++) {
			events.push([down + holdMs + (i * stepMs), 'm', 1, to.x, to.y, easeInOut(i / steps)]);
		}

		const end = down + holdMs + (steps * stepMs) + holdMs;
		events.push([end, 'b', button, false, 1]);
		await playWinEvents(events, end, [], [button]);
		return;
	}

	await mouse.setPosition(new Point(from.x, from.y));
	await mouse.pressButton(nutButton[button]);
	await sleep(holdMs);
	for (const p of path) {
		// eslint-disable-next-line no-await-in-loop
		await mouse.setPosition(new Point(p.x, p.y));
		// eslint-disable-next-line no-await-in-loop
		await sleep(stepMs);
	}

	await sleep(holdMs);
	await mouse.releaseButton(nutButton[button]);
}

/**
 * Move the real pointer to `to` along an eased path over about `ms`, instead of warping it there:
 * for people watching or recording, so they can follow where it goes. Logical screen coordinates.
 * On macOS it is one osascript run (which adds its start-up time, ~50-100 ms, before the move).
 */
export async function glidePointer(to: XY, ms: number): Promise<void> {
	const from = await mouse.getPosition();
	if (ms <= 0 || Math.hypot(to.x - from.x, to.y - from.y) < 3) {
		await mouse.setPosition(new Point(to.x, to.y));
		return;
	}

	const steps = Math.max(2, Math.round(ms / stepMs));
	const path = dragPath(from, to, steps);
	const pause = ms / steps;
	if (macNativeInput()) {
		const ops: MacOp[] = [];
		let previous: XY = from;
		for (const p of path) {
			ops.push(['move', p.x, p.y, p.x - previous.x, p.y - previous.y], ['sleep', pause]);
			previous = p;
		}

		runMac(ops);
		return;
	}

	if (winNativeInput()) {
		const events: WinEvent[] = [[0, 'm', 0, to.x, to.y, 0]];
		for (let i = 1; i <= steps; i++) {
			events.push([Math.round(i * pause), 'm', 0, to.x, to.y, easeInOut(i / steps)]);
		}

		await playWinEvents(events, ms);
		return;
	}

	for (const p of path) {
		// eslint-disable-next-line no-await-in-loop
		await mouse.setPosition(new Point(p.x, p.y));
		// eslint-disable-next-line no-await-in-loop
		await sleep(pause);
	}
}

/**
 * Windows: relative SendInput moves (MOUSEEVENTF_MOVE without ABSOLUTE), which reach games
 * reading raw input as real deltas even when the cursor is locked.
 */
const windowsRelativeScript = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace ComputerUseMcp -Name Input -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public MOUSEINPUT mi; }
[DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
public static void Move(int dx, int dy) {
	var i = new INPUT[1];
	i[0].type = 0; i[0].mi.dx = dx; i[0].mi.dy = dy; i[0].mi.dwFlags = 1;
	if (SendInput(1, i, System.Runtime.InteropServices.Marshal.SizeOf(typeof(INPUT))) != 1) throw new System.ComponentModel.Win32Exception();
}
'@
foreach ($step in ($env:COMPUTER_USE_MCP_STEPS -split ';')) {
	$d = $step -split ','
	[ComputerUseMcp.Input]::Move([int]$d[0], [int]$d[1])
	Start-Sleep -Milliseconds ${stepMs}
}
`;

/**
 * Move the mouse by (dx, dy) as relative motion with real deltas. This is what turns a game
 * camera, including when the cursor is locked to the window centre (first person, shift-lock).
 */
export async function moveRelative(dx: number, dy: number, opts: {fast?: boolean} = {}): Promise<void> {
	// fast (for aim): a few big steps a few ms apart; games apply each delta whole, so nothing is lost
	const steps = opts.fast ? relativeSteps(dx, dy, Math.min(4, Math.max(1, Math.ceil(Math.hypot(dx, dy) / 150)))) : relativeSteps(dx, dy);
	const stepMs = opts.fast ? 4 : frameStepMs;

	if (macNativeInput()) {
		// Every event stays where the cursor is and carries the motion only in its delta fields. A game
		// that has captured the mouse reads just those; events whose position wanders (off screen on a
		// long turn) lose part of their motion, measured in Roblox at 15-30 counts per 2,600, and the
		// cursor would end up parked over some other window, where the next click lands
		const {x, y} = await mouse.getPosition();
		const ops: MacOp[] = [];
		for (const d of steps) {
			ops.push(['move', x, y, d.x, d.y], ['sleep', stepMs]);
		}

		runMac(ops);
		return;
	}

	if (winNativeInput()) {
		const events: WinEvent[] = steps.map((d, i): WinEvent => [i * stepMs, 'r', d.x, d.y]);
		await playWinEvents(events, steps.length * stepMs);
		return;
	}

	// Without the player: one PowerShell run of relative SendInput moves (slower to start)
	if (process.platform === 'win32') {
		const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
		execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
			'-NoProfile',
			'-NonInteractive',
			'-ExecutionPolicy',
			'Bypass',
			'-EncodedCommand',
			Buffer.from(windowsRelativeScript, 'utf16le').toString('base64'),
		], {
			env: {...process.env, COMPUTER_USE_MCP_STEPS: steps.map((d) => `${d.x},${d.y}`).join(';')},
			stdio: ['ignore', 'ignore', 'pipe'],
			timeout: 60_000,
		});
		return;
	}

	// Elsewhere: stepped absolute moves. Fine for desktop apps; games reading raw deltas may ignore them.
	const start = await mouse.getPosition();
	let {x, y} = start;
	for (const d of steps) {
		x += d.x;
		y += d.y;
		// eslint-disable-next-line no-await-in-loop
		await mouse.setPosition(new Point(x, y));
		// eslint-disable-next-line no-await-in-loop
		await sleep(stepMs);
	}
}

/** How long a click in place holds the button: long enough for a game that reads input once a frame. */
const pressHoldMs = 50;

/**
 * Press and release `button` where the pointer is, held for a few frames, without moving it (a
 * move would turn a locked game camera). For firing in games.
 */
export async function pressInPlace(button: DragButton): Promise<void> {
	if (macNativeInput()) {
		const {x, y} = await mouse.getPosition();
		runMac([['down', button, x, y], ['sleep', pressHoldMs], ['up', button, x, y]]);
		return;
	}

	if (winNativeInput()) {
		await playWinEvents([[0, 'b', button, true, 1], [pressHoldMs, 'b', button, false, 1]], pressHoldMs + 10);
		return;
	}

	await mouse.pressButton(nutButton[button]);
	await sleep(pressHoldMs);
	await mouse.releaseButton(nutButton[button]);
}
