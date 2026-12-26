import {screen} from '@nut-tree-fork/nut-js';
import {execFileSync} from 'node:child_process';
import {readFileSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';

/** A screen capture as tightly packed RGBA pixels. */
export type RawImage = {data: Buffer; width: number; height: number};

type Fallback = {
	name: string;
	/** Write a PNG of the primary display to `outPath`. */
	capture: (outPath: string) => void;
	/** Appended to the error when both nut-js and the fallback fail. */
	hint?: string;
};

/**
 * Captures the primary display with System.Drawing. The process is made DPI-aware first so the
 * capture is at physical resolution (matching nut-js) rather than the DPI-virtualized size.
 * The output path comes in through an environment variable so it never needs escaping.
 */
const windowsCaptureScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace ComputerUseMcp -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][ComputerUseMcp.Dpi]::SetProcessDPIAware()
$bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bitmap = New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
	$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
	$bitmap.Save($env:COMPUTER_USE_MCP_SCREENSHOT_PATH, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
	$graphics.Dispose()
	$bitmap.Dispose()
}
`;

function windowsPowerShellPath(): string {
	// MCP clients sometimes launch servers with a minimal PATH, so don't rely on it
	const systemRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
	return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

const fallbacks: Partial<Record<NodeJS.Platform, Fallback>> = {
	// e.g. on macOS 26+ where CGDisplayCreateImageForRect was removed
	darwin: {
		name: 'screencapture',
		capture(outPath) {
			execFileSync('screencapture', ['-x', outPath]);
		},
	},
	win32: {
		name: 'PowerShell',
		capture(outPath) {
			execFileSync(windowsPowerShellPath(), [
				'-NoProfile',
				'-NonInteractive',
				'-ExecutionPolicy',
				'Bypass',
				'-EncodedCommand',
				Buffer.from(windowsCaptureScript, 'utf16le').toString('base64'),
			], {
				env: {...process.env, COMPUTER_USE_MCP_SCREENSHOT_PATH: outPath},
				stdio: ['ignore', 'ignore', 'pipe'],
				timeout: 30_000,
				windowsHide: true,
			});
		},
		hint: 'Windows can only capture an unlocked, visible desktop: screenshots fail while the screen is locked, a UAC prompt is showing, or a Remote Desktop session is minimized or disconnected.',
	},
};

function errorMessage(error: unknown): string {
	let message: string;
	if (error instanceof Error) {
		// execFileSync errors carry the child's stderr, which has the useful part
		const stderr = (error as {stderr?: Buffer | string}).stderr?.toString().trim();
		message = stderr ? `${error.message}: ${stderr}` : error.message;
	} else {
		// nut-js rejects with plain strings
		message = String(error);
	}

	return message.replace(/\.$/, '');
}

async function captureWithFallback(fallback: Fallback): Promise<RawImage> {
	const outPath = join(tmpdir(), `computer-use-mcp-${process.pid}-${Date.now()}.png`);
	try {
		fallback.capture(outPath);
		const {data, info} = await sharp(readFileSync(outPath)).ensureAlpha().raw().toBuffer({resolveWithObject: true});
		return {data, width: info.width, height: info.height};
	} finally {
		try {
			unlinkSync(outPath);
		} catch {
			/* ignore cleanup errors */
		}
	}
}

/** nut-js's capture as packed RGBA: it is BGRA (on Windows and macOS), possibly with padded rows. */
async function grabWithNut(): Promise<RawImage> {
	const image = await screen.grab();
	const {width, height, byteWidth} = image;
	const rgb = image.data;
	// ColorMode.BGR
	const swap = image.colorMode === 0;
	const out = Buffer.allocUnsafe(width * height * 4);
	for (let y = 0; y < height; y++) {
		const row = y * byteWidth;
		const dst = y * width * 4;
		if (!swap) {
			rgb.copy(out, dst, row, row + (width * 4));
			continue;
		}

		for (let x = 0; x < width * 4; x += 4) {
			out[dst + x] = rgb[row + x + 2]!;
			out[dst + x + 1] = rgb[row + x + 1]!;
			out[dst + x + 2] = rgb[row + x]!;
			out[dst + x + 3] = 255;
		}
	}

	return {data: out, width, height};
}

/**
 * Grab the primary display, falling back to a platform-native capture tool if nut-js fails.
 * The image may be at physical resolution (Retina, Windows display scaling), so callers should
 * resize it into their own coordinate space rather than assume it matches the logical size.
 */
/**
 * How long to skip nut-js after it fails. A failing nut-js capture can take ~5 s to give up (seen on
 * macOS with a 5K display), and it fails the same way every time until something changes, so
 * retrying it before each screenshot cost 5 s per capture. The fallback (~0.25 s for screencapture)
 * is used meanwhile, and nut-js is tried again after this long.
 */
export const nutRetryMs = 10 * 60_000;

/** Capture with nut-js, or with the fallback while nut-js is known to fail. Exported for tests. */
export async function grabWith(
	nut: () => Promise<RawImage>,
	fallback: (() => Promise<RawImage>) | undefined,
	state: {skipNutUntil: number},
	now = Date.now(),
): Promise<RawImage> {
	if (fallback && now < state.skipNutUntil) {
		try {
			return await fallback();
		} catch {
			// The fallback broke too: try nut-js after all, below
		}
	}

	let nutError: unknown;
	try {
		const image = await nut();
		state.skipNutUntil = 0;
		return image;
	} catch (error) {
		nutError = error;
		state.skipNutUntil = now + nutRetryMs;
	}

	if (!fallback) {
		throw new Error(`Failed to take screenshot: ${errorMessage(nutError)}`);
	}

	try {
		return await fallback();
	} catch (fallbackError) {
		throw new Error([
			'Failed to take screenshot.',
			`nut-js: ${errorMessage(nutError)}.`,
			`fallback: ${errorMessage(fallbackError)}.`,
		].join(' '));
	}
}

const nutState = {skipNutUntil: 0};

export async function grabScreen(): Promise<RawImage> {
	const fallback = fallbacks[process.platform];
	try {
		return await grabWith(grabWithNut, fallback && (async () => captureWithFallback(fallback)), nutState);
	} catch (error) {
		throw new Error([errorMessage(error).replace(/fallback:/, `${fallback?.name ?? 'fallback'} fallback:`), fallback?.hint].filter(Boolean).join(' '));
	}
}

/**
 * Encode a capture for the model: resized to `width` x `height` (API image space), with a red
 * crosshair at `cursor` (in that space) if given. PNG with a palette, quantised fast (effort 1, no
 * dithering): text stays crisp, the size is about a lossless PNG's quarter, and it takes ~150 ms
 * for a 1388x868 image rather than the ~1 s the default quantiser effort took.
 */
/** JPEG quality screenshots are sent at unless asked otherwise; 100 sends a lossless PNG. */
export const defaultScreenshotQuality = 75;

/**
 * Resize a capture to the API image size and encode it: JPEG at `quality` (about 5 ms and 150 KB for
 * a 1464x823 screen, against 90 ms and 425 KB for the PNG), or PNG at quality 100. The model reads it
 * by its pixels either way, so this saves encoding and upload time, not image tokens.
 */
export async function encodeScreenshot(image: RawImage, width: number, height: number, cursor?: {x: number; y: number}, quality = 100): Promise<Buffer> {
	const small = await sharp(image.data, {raw: {width: image.width, height: image.height, channels: 4}})
		.resize(width, height, {fit: 'fill'})
		.removeAlpha()
		.raw()
		.toBuffer();
	if (cursor) {
		drawCrosshair(small, width, height, cursor.x, cursor.y);
	}

	const out = sharp(small, {raw: {width, height, channels: 3}});
	if (quality < 100) {
		return out.jpeg({quality: Math.max(1, Math.round(quality))}).toBuffer();
	}

	return out
		.png({
			palette: true, quality: 80, effort: 1, dither: 0,
		})
		.toBuffer();
}

/** A red crosshair, 41 px across and 3 px thick, into packed RGB pixels. */
export function drawCrosshair(rgb: Buffer, width: number, height: number, cx: number, cy: number): void {
	const size = 20;
	const set = (x: number, y: number) => {
		if (x >= 0 && x < width && y >= 0 && y < height) {
			const i = ((y * width) + x) * 3;
			rgb[i] = 255;
			rgb[i + 1] = 0;
			rgb[i + 2] = 0;
		}
	};

	if (cx < 0 || cx >= width || cy < 0 || cy >= height) {
		return;
	}

	for (let d = -size; d <= size; d++) {
		for (const t of [-1, 0, 1]) {
			set(cx + d, cy + t);
			set(cx + t, cy + d);
		}
	}
}
