/**
 * Text-line recognizer core (PP-OCRv5 CTC model). Environment-agnostic: the
 * plugin passes the browser canvas + ONNX Runtime Web, the eval harness passes
 * @napi-rs/canvas + onnxruntime-node, so both run exactly this code.
 */
import { Box, strokePath, strokesBounds } from "../stroke";
import { Stroke } from "../types";
import { CorrectOptions, Posteriors, ReadWord, Reading, correctWords } from "./correct";

/* Minimal shapes of the canvas / ORT APIs we use. */
export interface Ctx2D {
	fillStyle: unknown;
	fillRect(x: number, y: number, w: number, h: number): void;
	setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
	fill(path: never): void;
	drawImage(...args: never[]): void;
	getImageData(x: number, y: number, w: number, h: number): { data: ArrayLike<number> };
}
export interface CanvasLike {
	width: number;
	height: number;
	getContext(type: "2d"): Ctx2D | null;
}
export interface OcrRuntime {
	createCanvas(w: number, h: number): CanvasLike;
	Path2D: new (d: string) => unknown;
	Tensor: new (type: "float32", data: Float32Array, dims: number[]) => unknown;
}
export interface SessionLike {
	readonly inputNames: readonly string[];
	readonly outputNames: readonly string[];
	run(feeds: Record<string, unknown>): Promise<Record<string, { dims: readonly number[]; data: unknown }>>;
	release?(): Promise<void>;
}

export interface Word {
	text: string;
	conf: number; // lowest character probability in the word
}
/**
 * One character as the model read it (before word correction), with where it
 * sits: x0..x1 is the stretch of the line the model put the character in, in
 * the coordinates of the ink (logical page units; pixels for an image). Spaces
 * between words are characters too.
 */
export interface RecChar {
	c: string;
	p: number;
	x0: number;
	x1: number;
}
export interface RecResult {
	text: string;
	words: Word[];
	conf: number; // mean character probability for the line
	chars: RecChar[];
}

export const EMPTY: RecResult = { text: "", words: [], conf: 0, chars: [] };

/**
 * How a line is read. The correction options say when the line is a table row or
 * cell (not a sentence); `raw` skips the word correction, for callers asking what
 * the ink looks like (letters or not) rather than what it says.
 */
export type ReadOptions = CorrectOptions & { raw?: boolean };

/** Keep output to Latin text, Greek, arrows and math symbols (the multilingual model also knows ~18k CJK characters). */
function allowedChar(c: string): boolean {
	const code = c.codePointAt(0) ?? 0;
	return code <= 0x024f || (code >= 0x0370 && code <= 0x03ff) || (code >= 0x2000 && code <= 0x22ff);
}

/**
 * Model classes that look the same on paper. Their probabilities are pooled
 * and the result written as the form notes use: the multilingual model only
 * knows Greek mu, but in notes it is the micro sign (µL); Greek capitals and
 * o/v/p/x-like small letters are Latin letters far more often than Greek in
 * English text.
 */
const TWINS: Record<string, string> = {
	μ: "µ",
	Α: "A", Β: "B", Ε: "E", Ζ: "Z", Η: "H", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T", Υ: "Y", Χ: "X",
	ο: "o", ν: "v", ρ: "p", υ: "u", χ: "x", ι: "i", κ: "k",
	"∆": "Δ", "‐": "-", "‑": "-",
};

/** The character a model class is written as (twins above, plus NFKC look-alikes such as Roman numeral Ⅰ). */
export function canonicalChar(c: string): string {
	if (TWINS[c] || c === "µ") return TWINS[c] ?? c;
	const n = c.normalize("NFKC");
	return [...n].length === 1 ? n : c;
}

const H = 48; // model input height
/**
 * Ink box height inside the 48 px input, and horizontal squeeze. Drawing the
 * line a little smaller than the input (32 of 48 px) and 15% narrower than its
 * true shape reads better than filling it, closer to the proportions of the
 * printed text lines the model was trained on.
 */
const INK_H = 32;
const X_SQUEEZE = 0.85;
/**
 * The model gives one CTC frame per 8 px of input width, and it can only put
 * out a character per frame. When most characters it read follow each other
 * with no blank frame between them (CROWDED), the writing was too tight for
 * the frames and characters or whole words were likely dropped: the line is
 * read again drawn bigger and unsqueezed (about 1.5 times wider), and that
 * reading is kept unless it found fewer characters.
 */
const FRAME = 8;
const CROWDED = 0.4;
const WIDE_INK_H = 40;
const WIDE_SQUEEZE = 1;
const MAX_SCALE = 2; // never blow a lone dot up past 2x
const PAD = 8;
/** Widest model input (a single run of ink wider than this is cut off at the edge). */
const MAX_W = 3200;
/**
 * Lines wider than this are read in pieces split at their widest gaps. The
 * model reads inputs up to about this width well; much wider ones (well under
 * MAX_W) come out garbled or empty.
 */
const PIECE_W = 1000;
/**
 * Pen width relative to the writing's core height (the band holding half the
 * ink, about the height of a small letter). Written at normal zoom it sits
 * between PEN_THIN and PEN_THICK. Ink written zoomed out keeps its pen width
 * while the letters shrink, so it reads as very bold and is drawn with the
 * typical width instead; ink written zoomed in is drawn no thinner than
 * PEN_THIN. Lines shorter than PEN_MIN_INK pen widths (a dot, a dash) have no
 * letter size to go by and are left as they are.
 */
const PEN_THIN = 0.3;
const PEN_THICK = 0.75;
const PEN_TYPICAL = 0.5;
const PEN_MIN_INK = 2;

/** A dot the model reads before the first word of a line is a bullet the layout did not catch (the English model reads it as "."). */
const LONE_DOT = /^[.·•∙⋅]$/;

export interface RecognizerOptions {
	/** Fix likely misreads with the word lists and the model's runner-up characters (default true). */
	correct?: boolean;
	/** Sees every word's scored readings when correcting, for debugging. */
	trace?: (w: ReadWord, r: Reading[]) => void;
}

interface DecodedChar {
	c: string;
	p: number;
	t0: number; // first and last frame where it was the top class
	t1: number;
}

/** Where a line is drawn in the model input: input x = PAD + (x - x0) * sx. */
interface Placement {
	x0: number;
	sx: number;
	scale: number;
	y: number; // vertical offset: input y = y + ink y * scale
}

/** The greedy CTC reading of one model input, before word correction. */
interface RawRead {
	chars: DecodedChar[];
	P: Float32Array; // pooled per-frame probabilities, T x G
	T: number;
	frameX: (t: number) => number; // frame -> x in the ink's coordinates
	crowding: number; // share of characters that follow another with no blank frame between
}

/**
 * Height of the band that holds half of the line's ink (by pen-path length):
 * the core of the writing, close to the height of a small letter whether or
 * not the line has capitals, ascenders or descenders.
 */
export function coreHeight(strokes: Stroke[]): number {
	let y0 = Infinity, y1 = -Infinity;
	for (const s of strokes) for (const [, y] of s.points) (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y));
	if (!(y1 > y0)) return 0;
	// Ink length per height band; each pen segment spreads its length over the bands it crosses, so sparse input (a mouse) weighs like dense input.
	const BINS = 256, step = (y1 - y0) / BINS;
	const mass = new Float64Array(BINS);
	let total = 0;
	for (const s of strokes)
		for (let i = 1; i < s.points.length; i++) {
			const [ax, ay] = s.points[i - 1], [bx, by] = s.points[i];
			const len = Math.hypot(bx - ax, by - ay);
			if (!(len > 0)) continue;
			total += len;
			const lo = Math.min(BINS - 1, Math.floor((Math.min(ay, by) - y0) / step)), hi = Math.min(BINS - 1, Math.floor((Math.max(ay, by) - y0) / step));
			for (let k = lo; k <= hi; k++) mass[k] += len / (hi - lo + 1);
		}
	if (!(total > 0)) return 0;
	// Shortest run of bands holding half the ink.
	let best = BINS, acc = 0, j = 0;
	for (let i = 0; i < BINS; i++) {
		while (j < BINS && acc < total / 2) acc += mass[j++];
		if (acc < total / 2) break;
		best = Math.min(best, j - i);
		acc -= mass[i];
	}
	return best * step;
}

/**
 * The line's strokes with a pen width that suits their letter size (see
 * PEN_THIN/PEN_THICK). Strokes already in range come back unchanged.
 */
export function penForReading(strokes: Stroke[]): Stroke[] {
	// One stroke alone (a scribble checked on its own, one joined-up word) says too little about the letter size.
	if (strokes.length < 2) return strokes;
	const size = [...strokes.map((s) => s.size)].sort((a, b) => a - b)[strokes.length >> 1];
	let y0 = Infinity, y1 = -Infinity;
	for (const s of strokes) for (const [, y] of s.points) (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y));
	if (!(size > 0) || !(y1 - y0 >= PEN_MIN_INK * size)) return strokes;
	const core = coreHeight(strokes);
	if (!(core > 0)) return strokes;
	const r = size / core;
	const f = Math.min(4, Math.max(0.25, r > PEN_THICK ? PEN_TYPICAL / r : r < PEN_THIN ? PEN_THIN / r : 1));
	return f === 1 ? strokes : strokes.map((s) => ({ ...s, size: s.size * f }));
}

/**
 * Split a line into runs of strokes no wider than maxW (logical units), at the
 * widest gaps between strokes. A run with no gap to split at is kept whole.
 */
export function splitAtGaps(strokes: Stroke[], maxW: number): Stroke[][] {
	const items = strokes.map((s) => ({ s, b: strokesBounds([s]) })).filter((i): i is { s: Stroke; b: Box } => !!i.b);
	const split = (run: typeof items): (typeof items)[] => {
		const x0 = Math.min(...run.map((i) => i.b.x)), x1 = Math.max(...run.map((i) => i.b.x + i.b.w));
		if (x1 - x0 <= maxW || run.length < 2) return [run];
		const sorted = [...run].sort((a, b) => a.b.x - b.b.x);
		// Gaps between the ink so far and the next stroke; prefer ones that leave at least a quarter on each side.
		let reach = -Infinity, best = -1, bestW = 0, bestBalanced = false;
		sorted.forEach((it, k) => {
			if (k > 0 && it.b.x > reach) {
				const w = it.b.x - reach, at = (reach + it.b.x) / 2;
				const balanced = at - x0 >= (x1 - x0) / 4 && x1 - at >= (x1 - x0) / 4;
				if ((balanced && !bestBalanced) || (balanced === bestBalanced && w > bestW)) (best = k), (bestW = w), (bestBalanced = balanced);
			}
			reach = Math.max(reach, it.b.x + it.b.w);
		});
		if (best < 0) return [run];
		return [...split(sorted.slice(0, best)), ...split(sorted.slice(best))];
	};
	return items.length ? split(items).map((run) => run.map((i) => i.s)) : [];
}

export class Recognizer {
	/** Model class -> output group (0 = CTC blank, -1 = never output); look-alike twins share a group. */
	private groupOf: Int32Array;
	private groupChar: string[] = [""];
	private groupIndex = new Map<string, number>();
	private correct: boolean;
	private trace?: RecognizerOptions["trace"];
	/** One drawing surface and input buffer, reused for every line (reads are queued, so they never overlap). */
	private surface: CanvasLike | null = null;
	private input = new Float32Array(0);
	private paths = new WeakMap<Stroke, unknown>();
	private queue: Promise<unknown> = Promise.resolve();

	constructor(
		readonly session: SessionLike,
		dict: string[],
		private rt: OcrRuntime,
		opts: RecognizerOptions = {}
	) {
		this.groupOf = new Int32Array(dict.length + 1).fill(-1);
		this.groupOf[0] = 0;
		dict.forEach((c, i) => {
			if (!allowedChar(c)) return;
			const key = canonicalChar(c);
			let g = this.groupIndex.get(key);
			if (g === undefined) {
				g = this.groupChar.push(key) - 1;
				this.groupIndex.set(key, g);
			}
			this.groupOf[i + 1] = g;
		});
		this.correct = opts.correct ?? true;
		this.trace = opts.trace;
	}

	/** Number of model classes this recognizer expects (character list plus the CTC blank). */
	get classes(): number {
		return this.groupOf.length;
	}

	/** Run reads one at a time: they share the drawing surface and input buffer. */
	private serial<T>(f: () => Promise<T>): Promise<T> {
		const p = this.queue.then(f, f);
		this.queue = p.catch(() => undefined);
		return p;
	}

	/** Where the line with ink box b goes in the model input, drawn inkH px high and squeezed horizontally. */
	private place(b: Box, inkH: number, squeeze: number): Placement {
		const scale = Math.min(MAX_SCALE, inkH / Math.max(b.h, 1));
		return { x0: b.x, sx: scale * squeeze, scale, y: (H - b.h * scale) / 2 - b.y * scale };
	}

	/** A canvas at least W px wide, cleared to white over its first W columns, for one line. */
	private canvasFor(W: number): { c: CanvasLike; ctx: Ctx2D } {
		if (!this.surface || this.surface.width < W) this.surface = this.rt.createCanvas(Math.max(W, Math.min(MAX_W, 1024)), H);
		const ctx = this.surface.getContext("2d")!;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, W, H);
		return { c: this.surface, ctx };
	}

	/** Draw strokes (black on white) at a placement; returns the input width used. */
	private draw(strokes: Stroke[], at: Placement, width: number): { c: CanvasLike; W: number } {
		const W = Math.min(MAX_W, Math.max(32, Math.ceil(width * at.sx) + 2 * PAD));
		const { c, ctx } = this.canvasFor(W);
		ctx.fillStyle = "#000";
		ctx.setTransform(at.sx, 0, 0, at.scale, PAD - at.x0 * at.sx, at.y);
		for (const s of strokes) {
			if (s.tool !== "pen") continue;
			let p = this.paths.get(s);
			if (!p) this.paths.set(s, (p = new this.rt.Path2D(strokePath(s))));
			ctx.fill(p as never);
		}
		return { c, W };
	}

	/** Render one text line of strokes (black on white) at the model's input height, as it is first read (for inspection). */
	renderStrokes(strokes: Stroke[]): CanvasLike | null {
		const pen = penForReading(strokes);
		const b = strokesBounds(pen);
		if (!b) return null;
		const { W } = this.draw(pen, this.place(b, INK_H, X_SQUEEZE), b.w);
		const out = this.rt.createCanvas(W, H);
		(out.getContext("2d")!.drawImage as (...a: unknown[]) => void)(this.surface, 0, 0, W, H, 0, 0, W, H);
		return out;
	}

	/** Recognize one text line given as strokes. */
	strokes(strokes: Stroke[], opts: ReadOptions = {}): Promise<RecResult> {
		const pen = penForReading(strokes.filter((s) => s.tool === "pen"));
		const b = strokesBounds(pen);
		if (!b) return Promise.resolve(EMPTY);
		return this.serial(() => this.readLine(pen, b, opts));
	}

	/**
	 * Read a line: in pieces if it is too wide for one model input, and each
	 * piece again wider if its characters crowded the frames.
	 */
	private async readLine(strokes: Stroke[], b: Box, opts: ReadOptions): Promise<RecResult> {
		const parts: RecResult[] = [];
		for (const [run, rb] of this.pieces(strokes, b, INK_H, X_SQUEEZE)) {
			const first = await this.readRaw(run, this.place(rb, INK_H, X_SQUEEZE), rb);
			let pick = [first];
			if (first.crowding >= CROWDED) {
				const again: RawRead[] = [];
				for (const [sub, sb] of this.pieces(run, rb, WIDE_INK_H, WIDE_SQUEEZE)) again.push(await this.readRaw(sub, this.place(sb, WIDE_INK_H, WIDE_SQUEEZE), sb));
				// The wider reading is there to recover dropped characters: keep it only when it found more.
				// On a tie it is just a second opinion, and swapping would trade a right reading for a
				// plausible wrong one as often as not (-80C read again as -50C, S1 as S7).
				if (again.reduce((n, r) => n + r.chars.length, 0) > first.chars.length) pick = again;
			}
			const lineStart = !parts.length;
			parts.push(joinReadings(pick.map((r, i) => this.finish(r, opts, lineStart && !i))));
		}
		return joinReadings(parts);
	}

	/**
	 * The ink as pieces that each fit one model input (PIECE_W) when drawn on
	 * their own: usually the whole line; a longer one is split at its widest
	 * gaps, and a piece that still does not fit (drawn bigger on its own) again.
	 */
	private pieces(ink: Stroke[], ib: Box, inkH: number, squeeze: number): [Stroke[], Box][] {
		const sx = this.place(ib, inkH, squeeze).sx;
		if (ib.w * sx <= PIECE_W - 2 * PAD) return [[ink, ib]];
		const runs = splitAtGaps(ink, (PIECE_W - 2 * PAD) / sx);
		if (runs.length < 2) return [[ink, ib]];
		return runs.flatMap((r) => this.pieces(r, strokesBounds(r)!, inkH, squeeze));
	}

	/** Draw a run of strokes (ink box rb) at a placement, its left edge at the run's ink, and read it. */
	private async readRaw(run: Stroke[], at: Placement, rb: Box): Promise<RawRead> {
		const { c, W } = this.draw(run, at, rb.w);
		return this.runModel(c, W, (px) => at.x0 + (px - PAD) / at.sx);
	}

	/** Recognize an arbitrary image of one text line (cropped to the ink and scaled first). */
	canvas(c: CanvasLike): Promise<RecResult> {
		return this.serial(async () => {
			const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
			let x0 = c.width, y0 = c.height, x1 = -1, y1 = -1;
			for (let y = 0; y < c.height; y++)
				for (let x = 0; x < c.width; x++) {
					const i = (y * c.width + x) * 4;
					if (d[i] + d[i + 1] + d[i + 2] < 600) {
						if (x < x0) x0 = x;
						if (x > x1) x1 = x;
						if (y < y0) y0 = y;
						if (y > y1) y1 = y;
					}
				}
			if (x1 < 0) return EMPTY;
			const w = x1 - x0 + 1, h = y1 - y0 + 1, k = Math.min(MAX_SCALE, INK_H / h), kx = k * X_SQUEEZE;
			const W = Math.min(MAX_W, Math.max(32, Math.round(w * kx) + 2 * PAD));
			const { c: src, ctx } = this.canvasFor(W);
			(ctx.drawImage as (...a: unknown[]) => void)(c, x0, y0, w, h, PAD, (H - h * k) / 2, w * kx, h * k);
			return this.finish(await this.runModel(src, W, (px) => x0 + (px - PAD) / kx), {}, true);
		});
	}

	/** Run the model on a canvas exactly H px tall and decode the CTC output. */
	async run(src: CanvasLike): Promise<RecResult> {
		return this.serial(async () => this.finish(await this.runModel(src, src.width, (px) => px), {}, true));
	}

	/** Run the model on the first W columns of a canvas H px tall; toX maps input x back to the ink's coordinates. */
	private async runModel(src: CanvasLike, W: number, toX: (px: number) => number): Promise<RawRead> {
		const px = src.getContext("2d")!.getImageData(0, 0, W, H).data;
		const plane = H * W;
		if (this.input.length < 3 * plane) this.input = new Float32Array(3 * H * Math.max(W, Math.min(MAX_W, 1024)));
		const f = this.input.subarray(0, 3 * plane);
		for (let i = 0; i < plane; i++) {
			const v = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3 / 127.5 - 1;
			f[i] = f[plane + i] = f[2 * plane + i] = v;
		}
		const out = await this.session.run({ [this.session.inputNames[0]]: new this.rt.Tensor("float32", f, [1, 3, H, W]) });
		const o = out[this.session.outputNames[0]];
		const [, T, C] = o.dims as number[];
		// Frames span the input evenly (FRAME px each for this model).
		const step = W / Math.max(T, 1);
		return this.rawDecode(o.data as Float32Array, T, C, (t) => toX(t * step));
	}

	/** Pool the model's per-frame class probabilities into output groups (T x G). */
	private pool(data: Float32Array, T: number, C: number): Float32Array {
		const G = this.groupChar.length;
		const P = new Float32Array(T * G);
		for (let t = 0; t < T; t++)
			for (let k = 0; k < C; k++) {
				const g = this.groupOf[k];
				if (g >= 0) P[t * G + g] += data[t * C + k];
			}
		return P;
	}

	/** Greedy CTC decode over the pooled groups, keeping per-character probabilities, then correct the words. */
	decode(data: Float32Array, T: number, C: number, opts: ReadOptions = {}): RecResult {
		return this.finish(this.rawDecode(data, T, C, (t) => t * FRAME), opts, true);
	}

	/** Greedy CTC decode: each character with its best probability and the frames where it was the top class. */
	private rawDecode(data: Float32Array, T: number, C: number, frameX: (t: number) => number): RawRead {
		const G = this.groupChar.length;
		const P = this.pool(data, T, C);
		const chars: DecodedChar[] = [];
		let prev = 0, touching = 0;
		for (let t = 0; t < T; t++) {
			let best = -1, bi = 0;
			for (let g = 0; g < G; g++)
				if (P[t * G + g] > best) {
					best = P[t * G + g];
					bi = g;
				}
			const last = chars[chars.length - 1];
			if (bi !== 0 && bi !== prev) {
				if (prev !== 0) touching++;
				chars.push({ c: this.groupChar[bi], p: best, t0: t, t1: t });
			} else if (bi !== 0 && last) (last.p = Math.max(last.p, best)), (last.t1 = t);
			prev = bi;
		}
		return { chars, P, T, frameX, crowding: chars.length ? touching / chars.length : 0 };
	}

	/** Turn a raw reading into words: × and bullet-dot fixes, then the word correction. */
	private finish(read0: RawRead, opts: ReadOptions, lineStart: boolean): RecResult {
		const { chars, P, T, frameX } = read0;
		const G = this.groupChar.length;
		// The model often reads a handwritten x as ×; keep × only between numbers (3 × 4).
		const raw = chars.map((ch) => ch.c).join("");
		chars.forEach((ch, i) => {
			if (ch.c === "×" && !(/\d\s*$/.test(raw.slice(0, i)) && /^\s*\d/.test(raw.slice(i + 1)))) ch.c = "x";
		});
		// A dot before the first word, alone or run into it (". milk", ".milk"), is a bullet: say so with "·" and read the word alone.
		const first = lineStart ? chars.findIndex((ch) => !/\s/.test(ch.c)) : -1;
		const after = first >= 0 && LONE_DOT.test(chars[first].c) ? chars.slice(first + 1).find((ch) => !/\s/.test(ch.c)) : undefined;
		const dot = after && /\p{L}/u.test(after.c) ? chars[first] : null;
		const read = splitWords(dot ? chars.map((ch) => (ch === dot ? { ...ch, c: " " } : ch)) : chars, T);
		const asRead: Word[] = read.map((w) => ({ text: w.text, conf: Math.min(...w.probs) }));
		let words = asRead;
		if (this.correct && !opts.raw && read.length) {
			// A corrected word may cover several read words (a split word re-joined); it keeps their lowest confidence.
			let i = 0;
			words = correctWords(read, this.posteriors(P, T, G), undefined, this.trace, opts).map(({ text, covers }) => ({
				text,
				conf: Math.min(...asRead.slice(i, (i += covers)).map((w) => w.conf)),
			}));
		}
		if (dot) words.unshift({ text: "·", conf: dot.p });
		const ps = chars.filter((ch) => !/\s/.test(ch.c)).map((ch) => ch.p);
		return {
			text: words.map((w) => w.text).join(" "),
			words,
			conf: ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0,
			chars: chars.map((ch) => ({ c: ch.c, p: ch.p, x0: frameX(ch.t0), x1: frameX(ch.t1 + 1) })),
		};
	}

	/** View of the pooled model output that the corrector reads: per-frame probability by character. */
	private posteriors(P: Float32Array, T: number, G: number): Posteriors {
		const space = this.groupIndex.get(" ") ?? -1;
		return {
			T,
			p: (t, c) => {
				const g = this.groupIndex.get(c);
				return g === undefined ? 0 : P[t * G + g];
			},
			gap: (t) => P[t * G] + (space >= 0 ? P[t * G + space] : 0),
		};
	}
}

/** One reading from the readings of a line's pieces, left to right. */
function joinReadings(parts: RecResult[]): RecResult {
	const kept = parts.filter((r) => r.text || r.chars.length);
	if (kept.length <= 1) return kept[0] ?? EMPTY;
	const chars: RecChar[] = [];
	kept.forEach((r, i) => {
		const prev = chars[chars.length - 1];
		if (i && prev && r.chars.length) chars.push({ c: " ", p: 1, x0: prev.x1, x1: r.chars[0].x0 });
		chars.push(...r.chars);
	});
	const ps = chars.filter((ch) => !/\s/.test(ch.c)).map((ch) => ch.p);
	return {
		text: kept.map((r) => r.text).filter(Boolean).join(" "),
		words: kept.flatMap((r) => r.words),
		conf: ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : 0,
		chars,
	};
}

/** Group decoded characters into words; each word owns the frames between the spaces around it. */
function splitWords(chars: DecodedChar[], T: number): ReadWord[] {
	const words: ReadWord[] = [];
	let start = -1;
	const push = (end: number) => {
		if (start < 0) return;
		const run = chars.slice(start, end);
		words.push({
			text: run.map((x) => x.c).join(""),
			probs: run.map((x) => x.p),
			spans: run.map((x): [number, number] => [x.t0, x.t1]),
			t0: start > 0 ? chars[start - 1].t1 + 1 : 0,
			t1: end < chars.length ? chars[end].t0 - 1 : T - 1,
		});
		start = -1;
	};
	chars.forEach((ch, i) => {
		if (/\s/.test(ch.c)) push(i);
		else if (start < 0) start = i;
	});
	push(chars.length);
	return words;
}

/** Paddle's inference.yml lists the characters one per line under character_dict. */
export function parseDict(yml: string): string[] {
	const lines = yml.split("\n");
	const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
	if (start < 0) return [];
	const dict: string[] = [];
	for (const l of lines.slice(start + 1)) {
		const m = l.match(/^\s*- (.*)$/);
		if (!m) break;
		let c = m[1];
		if (/^'.*'$/.test(c)) c = c.slice(1, -1).replace(/''/g, "'");
		else if (/^".*"$/.test(c)) c = JSON.parse(c);
		dict.push(c);
	}
	dict.push(" "); // Paddle appends the space class
	return dict;
}
