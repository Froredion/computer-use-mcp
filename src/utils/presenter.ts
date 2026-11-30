import {mouse, Point} from '@nut-tree-fork/nut-js';
import {glidePointer, dragPath, type XY} from './pointer.js';
import {
	keyLabel, overlay as sharedOverlay, sequenceOverlay, typedLabel, typingMs, type Overlay, type OverlaySettings,
} from './overlay.js';
import {compileSequence, type CompiledSequence} from './sequence.js';
import {playOnMac} from './sequenceMac.js';

const sleep = async (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, ms);
});

/**
 * Glide the real pointer to `to` (logical points) over `ms`. On macOS this is an eased run_sequence
 * move, played by its native player, which keeps to time (about 0.1 s of osascript start-up on top);
 * elsewhere stepped nut-js moves.
 */
async function glideRealPointer(to: XY, ms: number): Promise<void> {
	if (process.platform === 'darwin' && !process.env.COMPUTER_USE_MCP_NO_NATIVE_INPUT && ms > 0) {
		const x = Math.round(to.x);
		const y = Math.round(to.y);
		// Logical coordinates already, so a 1:1 "screenshot" space just big enough to hold the target
		const space = {scale: 1, width: x + 1, height: y + 1};
		await playOnMac(compileSequence({tracks: [[{action: 'mouse_move', coordinate: [x, y], duration: ms / 1000}]]}, space));
		return;
	}

	await glidePointer(to, ms);
}

/**
 * Makes one tool call's actions visible: the overlay (when `show`) and the real-pointer glide (when
 * `realGlide`). With both off every method is a no-op apart from moveTo, which warps the pointer
 * exactly as before. Nothing here throws because of the overlay.
 */
export class Presenter {
	/** Whether the overlay is being drawn for this call. */
	readonly on: boolean;

	constructor(readonly settings: OverlaySettings, private readonly ov: Overlay = sharedOverlay) {
		this.on = settings.show && ov.ensure();
	}

	/** Wait for the overlay to be on screen, if this call is the one that started it. */
	async ready(): Promise<void> {
		if (this.on) {
			await this.ov.ready();
		}
	}

	/**
	 * Put the real pointer at `to` (logical points) before a mouse action. With the overlay on, the
	 * agent cursor glides there first and this waits for it to arrive; with real-pointer glide, the
	 * pointer itself glides. Otherwise it warps, as without the overlay.
	 */
	async moveTo(to: XY): Promise<void> {
		const ms = this.on ? this.ov.glide(to, this.settings.glideMs) : 0;
		if (this.settings.realGlide) {
			await glideRealPointer(to, this.settings.glideMs);
			return;
		}

		if (ms > 0) {
			await sleep(ms);
		}

		await mouse.setPosition(new Point(to.x, to.y));
	}

	/** Glide only the agent cursor (not the real pointer) to `to` and wait for it to arrive. */
	async glideAgentCursor(to: XY): Promise<void> {
		const ms = this.on ? this.ov.glide(to, this.settings.glideMs) : 0;
		if (ms > 0) {
			await sleep(ms);
		}
	}

	/** Ripple at `at`, or at the pointer when the action clicks where it is. */
	async click(at: XY | undefined, button = 'left', count = 1): Promise<void> {
		if (!this.on) {
			return;
		}

		const p = at ?? await mouse.getPosition();
		this.ov.send({
			cmd: 'click', x: Math.round(p.x), y: Math.round(p.y), button, count,
		});
	}

	/** The agent cursor follows a drag from `from` to `to`, taking about as long as the drag does. */
	drag(from: XY, to: XY, ms: number): void {
		if (!this.on) {
			return;
		}

		this.ov.send({cmd: 'path', points: dragPath(from, to).map((p) => [p.x, p.y]), ms});
	}

	/** Outline a found element, logical rect. */
	box(rect: {x: number; y: number; w: number; h: number}): void {
		if (this.on) {
			this.ov.send({
				cmd: 'box', x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.w), h: Math.round(rect.h),
			});
		}
	}

	/** Show a key or combo given as the action's text ("cmd+l"), with an optional suffix. */
	key(text: string, suffix = ''): void {
		if (this.on) {
			this.ov.send({cmd: 'key', text: `${keyLabel(text)}${suffix}`});
		}
	}

	/** Show a literal HUD label. */
	label(text: string): void {
		if (this.on) {
			this.ov.send({cmd: 'key', text});
		}
	}

	type(text: string): void {
		if (this.on) {
			this.ov.send({cmd: 'type', text: typedLabel(text), ms: typingMs(text)});
		}
	}

	/**
	 * The narration caption: a plain-language sentence, with "Step i+1 of total" and a progress bar
	 * when `progress` is given, or coloured as an outcome by `tone`. ttl seconds, then it fades.
	 */
	caption(text: string, opts: {ttl?: number; progress?: {i: number; total: number}; tone?: 'done' | 'failed'} = {}): void {
		if (this.on) {
			this.ov.send({
				cmd: 'caption',
				text,
				...(opts.ttl === undefined ? {} : {ttl: opts.ttl}),
				...(opts.progress ? {step: opts.progress.i + 1, total: opts.progress.total} : {}),
				...(opts.tone ? {tone: opts.tone} : {}),
			});
		}
	}

	/** The goal banner at the top of the screen; "" hides it. */
	goal(text: string, ttl?: number): void {
		if (this.on) {
			this.ov.send({cmd: 'goal', text, ...(ttl === undefined ? {} : {ttl})});
		}
	}

	/**
	 * Show a run_sequence's moves, clicks and keys as it plays. Call just before playback starts
	 * (`leadMs` early for players that take a moment to start); returns a function that cancels
	 * whatever hasn't been shown yet.
	 */
	async sequence(compiled: CompiledSequence, leadMs = 0): Promise<() => void> {
		if (!this.on) {
			return () => undefined;
		}

		const start = await mouse.getPosition();
		const timers = sequenceOverlay(compiled, start).map(({t, ev}) => setTimeout(() => {
			this.ov.send(ev);
		}, t + leadMs));
		return () => {
			for (const timer of timers) {
				clearTimeout(timer);
			}
		};
	}
}
