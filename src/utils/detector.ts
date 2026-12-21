/*
 * A small local object detector (YOLO-style ONNX model) for game loops: finds the things a game
 * shows (people, items, counters...) in a few milliseconds, so a loop can steer toward them every
 * frame without asking the model for a screenshot.
 *
 * Configured with COMPUTER_USE_MCP_DETECTOR=path/to/model.onnx. Next to it, model.json says what the
 * model knows:
 *   {"input": [h, w], "classes": ["person", "package", ...], "distance": {"package": 2.9, ...}}
 * `distance[class]` is k in distance ≈ k / (box height ÷ view height), fitted from the game's own
 * labels, for estimating how far away something is from its box (rough: it assumes the object is
 * upright and the camera's field of view is the one it was fitted with).
 *
 * onnxruntime-node is an optional dependency, loaded only when a detector is configured.
 */
import {readFileSync} from 'node:fs';

/** An RGB image, 3 bytes a pixel, row by row. */
export type Rgb = {w: number; h: number; data: Uint8Array};
/** A detection, in the image's pixels: top-left corner and size. */
export type Detection = {
	cls: string; score: number; x: number; y: number; w: number; h: number;
};

export type DetectorInfo = {input: [number, number]; classes: string[]; arrive?: Record<string, number>; distance?: Record<string, number>; distance_w?: Record<string, number>};

type Session = {
	inputNames: readonly string[];
	outputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, {data: Float32Array; dims: readonly number[]}>>;
};

type Ort = {
	InferenceSession: {create(path: string, options: Record<string, unknown>): Promise<unknown>};
	Tensor: unknown;
};

export class Detector {
	static async load(path: string): Promise<Detector> {
		const info = JSON.parse(readFileSync(path.replace(/\.onnx$/i, '.json'), 'utf8')) as DetectorInfo;
		if (!Array.isArray(info.input) || info.input.length !== 2 || !Array.isArray(info.classes)) {
			throw new Error(`${path}: the .json next to it needs "input": [h, w] and "classes": [...]`);
		}

		let ort: Ort;
		try {
			// By name, so it stays optional: nothing needs it installed unless a detector is configured
			const name = 'onnxruntime-node';
			ort = await import(name) as Ort;
		} catch {
			throw new Error('The detector needs onnxruntime-node: npm install onnxruntime-node');
		}

		// CoreML on macOS and DirectML on Windows run it on the GPU/NPU; CPU is the fallback for the rest
		const providers = process.platform === 'darwin' ? ['coreml', 'cpu'] : (process.platform === 'win32' ? ['dml', 'cpu'] : ['cpu']);
		const open = async (eps: string[]) => ort.InferenceSession.create(path, {executionProviders: eps, logSeverityLevel: 3}) as Promise<Session>;
		let session: Session;
		let onCpu = providers.length === 1;
		try {
			session = await open(providers);
		} catch {
			session = await open(['cpu']);
			onCpu = true;
		}

		const [h, w] = info.input;
		// Some models load on CoreML but fail on their first run (a layer it can't shape): then CPU
		const toCpu = onCpu ? undefined : async () => open(['cpu']);
		return new Detector(session, ort.Tensor as never, info, new Float32Array(3 * h * w), toCpu);
	}

	private constructor(
		private session: Session,
		private readonly Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown,
		readonly info: DetectorInfo,
		/** Reused input buffer: the model's input, CHW floats in 0-1. */
		private readonly input: Float32Array,
		private toCpu?: () => Promise<Session>,
	) {}

	/**
	 * Detect in `img`, scaled to fit the model's input (aspect kept, padded right and bottom).
	 * Boxes come back in `img`'s pixels.
	 */
	async detect(img: Rgb, {threshold = 0.35, iou = 0.5} = {}): Promise<Detection[]> {
		const [ih, iw] = this.info.input;
		const scale = Math.min(iw / img.w, ih / img.h);
		letterbox(img, this.input, iw, ih, scale);
		const feeds = {[this.session.inputNames[0]!]: new this.Tensor('float32', this.input, [1, 3, ih, iw])};
		let result: Record<string, {data: Float32Array; dims: readonly number[]}>;
		try {
			result = await this.session.run(feeds);
		} catch (error) {
			if (!this.toCpu) {
				throw error;
			}

			this.session = await this.toCpu();
			this.toCpu = undefined;
			result = await this.session.run(feeds);
		}

		const out = result[this.session.outputNames[0]!]!;
		return decode(out.data, out.dims, this.info.classes, threshold, iou)
			.map((d) => ({
				...d, x: d.x / scale, y: d.y / scale, w: d.w / scale, h: d.h / scale,
			}));
	}

	/** Rough distance to a detection from its height, or undefined if the class has no fit or it's cut off. */
	distance(d: Detection, viewHeight: number, viewWidth?: number): number | undefined {
		const k = this.info.distance?.[d.cls];
		if (k && d.y > 1 && d.y + d.h < viewHeight - 1) {
			return k / (d.h / viewHeight);
		}

		// Cut off at the top or bottom (close up): by its width, if that isn't cut off too
		const kw = this.info.distance_w?.[d.cls];
		if (kw && viewWidth !== undefined && d.x > 1 && d.x + d.w < viewWidth - 1) {
			return kw / (d.w / viewHeight);
		}

		return undefined;
	}
}

/** Scale `img` by `scale` (nearest pixel, centre-sampled) into a CHW float buffer of iw × ih, padded with grey. */
export function letterbox(img: Rgb, out: Float32Array, iw: number, ih: number, scale: number): void {
	const plane = iw * ih;
	out.fill(114 / 255);
	const w = Math.min(iw, Math.round(img.w * scale));
	const h = Math.min(ih, Math.round(img.h * scale));
	for (let y = 0; y < h; y++) {
		const sy = Math.min(img.h - 1, Math.floor((y + 0.5) / scale));
		const row = sy * img.w;
		for (let x = 0; x < w; x++) {
			const sx = Math.min(img.w - 1, Math.floor((x + 0.5) / scale));
			const s = (row + sx) * 3;
			const o = (y * iw) + x;
			out[o] = img.data[s]! / 255;
			out[plane + o] = img.data[s + 1]! / 255;
			out[(2 * plane) + o] = img.data[s + 2]! / 255;
		}
	}
}

/**
 * Decode a YOLOv8/11 head: [1, 4 + classes, anchors], each anchor (cx, cy, w, h, class scores...),
 * then non-maximum suppression per class.
 */
export function decode(data: Float32Array, dims: readonly number[], classes: string[], threshold: number, iou: number): Detection[] {
	const n = dims[2]!;
	const nc = dims[1]! - 4;
	const found: Detection[] = [];
	for (let a = 0; a < n; a++) {
		let best = -1;
		let score = threshold;
		for (let c = 0; c < nc; c++) {
			const s = data[((4 + c) * n) + a]!;
			if (s > score) {
				score = s;
				best = c;
			}
		}

		if (best >= 0) {
			const cx = data[a]!;
			const cy = data[n + a]!;
			const w = data[(2 * n) + a]!;
			const h = data[(3 * n) + a]!;
			found.push({
				cls: classes[best] ?? String(best), score, x: cx - (w / 2), y: cy - (h / 2), w, h,
			});
		}
	}

	return suppress(found, iou);
}

/** Non-maximum suppression per class: the best-scoring box of each overlapping group. */
function suppress(found: Detection[], iou: number): Detection[] {
	found.sort((p, q) => q.score - p.score);
	const kept: Detection[] = [];
	for (const d of found) {
		if (!kept.some((k) => k.cls === d.cls && overlap(k, d) > iou)) {
			kept.push(d);
		}
	}

	return kept;
}

/** Intersection over union of two boxes. */
export function overlap(p: {x: number; y: number; w: number; h: number}, q: {x: number; y: number; w: number; h: number}): number {
	const ix = Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x));
	const iy = Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));
	const inter = ix * iy;
	return inter / ((p.w * p.h) + (q.w * q.h) - inter || 1);
}

let shared: Promise<Detector> | undefined;
/** The configured detector (COMPUTER_USE_MCP_DETECTOR), loaded once; undefined when none is set. */
/** Forget the loaded detector, so the next use loads COMPUTER_USE_MCP_DETECTOR again (a newly trained one). */
export function resetDetector(): void {
	shared = undefined;
}

export async function configuredDetector(): Promise<Detector | undefined> {
	const path = process.env.COMPUTER_USE_MCP_DETECTOR;
	if (!path) {
		return undefined;
	}

	shared ??= Detector.load(path);
	try {
		return await shared;
	} catch (error) {
		shared = undefined;
		throw error;
	}
}
