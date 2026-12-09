/**
 * Shared stroke geometry for the layout modules. Every size a rule compares
 * against is a multiple of a measured letter height, so the rules hold at any
 * zoom or handwriting size.
 * Pure module (no DOM, no Obsidian).
 */
import { Box, strokesBounds } from "../stroke";
import { Point, Stroke } from "../types";

/** A stroke placed on the page. */
export interface Item {
	s: Stroke;
	b: Box; // inked box (pen width included)
	midY: number; // median point y: robust to ascenders and descenders
}

export function item(s: Stroke): Item {
	const b = strokesBounds([s])!;
	const ys = s.points.map((p) => p[1]).sort((a, b) => a - b);
	return { s, b, midY: ys[Math.floor(ys.length / 2)] };
}

export function median(xs: number[], fallback: number): number {
	if (!xs.length) return fallback;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)];
}

export const midX = (it: { b: Box }) => it.b.x + it.b.w / 2;
export const right = (it: { b: Box }) => it.b.x + it.b.w;
export const bottom = (it: { b: Box }) => it.b.y + it.b.h;

/** Length of a stroke's pen path. */
export function pathLength(s: Stroke): number {
	let len = 0;
	for (let i = 1; i < s.points.length; i++) len += Math.hypot(s.points[i][0] - s.points[i - 1][0], s.points[i][1] - s.points[i - 1][1]);
	return len;
}

/** Distance between a stroke's ends. */
export function chord(s: Stroke): number {
	const a = s.points[0], b = s.points[s.points.length - 1];
	return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Nearly straight: the ends are almost as far apart as the pen travelled. */
export function isStraight(s: Stroke): boolean {
	return s.points.length > 1 && chord(s) >= 0.9 * pathLength(s);
}

/** Extent of the strokes' points, without the pen width (a dot drawn with a fat pen is still a dot). */
export function pathBox(strokes: Stroke[]): Box {
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
	for (const s of strokes)
		for (const [x, y] of s.points) {
			x0 = Math.min(x0, x);
			y0 = Math.min(y0, y);
			x1 = Math.max(x1, x);
			y1 = Math.max(y1, y);
		}
	return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Points along the strokes no further apart than step, so sparse pen samples still trace the shape. */
export function samples(strokes: Stroke[], step: number): [number, number][] {
	const out: [number, number][] = [];
	for (const s of strokes) {
		const p = s.points;
		out.push([p[0][0], p[0][1]]);
		for (let i = 1; i < p.length; i++) {
			const n = Math.max(1, Math.ceil(Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) / step));
			for (let k = 1; k <= n; k++) out.push([p[i - 1][0] + ((p[i][0] - p[i - 1][0]) * k) / n, p[i - 1][1] + ((p[i][1] - p[i - 1][1]) * k) / n]);
		}
	}
	return out;
}

/** Direction changes of a 1-D signal, ignoring swings smaller than `hyst` (pen tremor, or anything short). */
export function turns(vals: number[], hyst: number): number {
	let n = 0, dir = 0, ext = vals[0];
	for (const v of vals) {
		if (dir === 0) {
			if (Math.abs(v - ext) > hyst) (dir = Math.sign(v - ext)), (ext = v);
		} else if ((v - ext) * dir > 0) ext = v;
		else if (Math.abs(v - ext) > hyst) n++, (dir = -dir), (ext = v);
	}
	return n;
}

/** Up-and-down turns along a stroke. */
export function verticalTurns(s: Stroke, hyst: number): number {
	return turns(s.points.map((p) => p[1]), hyst);
}

/** Sideways turns along a stroke. */
export function sidewaysTurns(s: Stroke, hyst: number): number {
	return turns(s.points.map((p) => p[0]), hyst);
}

/**
 * Typical letter height: the median inked height of strokes, leaving out dots
 * (under 6 units) and anything as big as a sketch or a long rule.
 */
export function typicalHeight(items: Item[]): number {
	return Math.max(12, median(items.map((i) => i.b.h).filter((h) => h > 6 && h < 150), 30));
}

/**
 * Letter height at any size: like typicalHeight, but with no bounds in page
 * units. The median inked height of strokes that are more than a tap of the
 * pen, then again without the strokes far taller or longer than that (sketch
 * outlines, rules).
 */
export function anySizeHeight(items: Item[]): number {
	const marks = items.filter((i) => {
		const p = pathBox([i.s]);
		return Math.max(p.w, p.h) >= 0.5 * i.s.size;
	});
	const first = median(marks.map((i) => i.b.h), 0);
	return median(marks.filter((i) => i.b.h <= 4 * first && !(isStraight(i.s) && pathLength(i.s) > 3 * first)).map((i) => i.b.h), first);
}

export function extent(items: { b: Box }[]): { top: number; bottom: number; left: number; right: number } {
	let top = Infinity, bot = -Infinity, left = Infinity, rt = -Infinity;
	for (const i of items) {
		top = Math.min(top, i.b.y);
		bot = Math.max(bot, i.b.y + i.b.h);
		left = Math.min(left, i.b.x);
		rt = Math.max(rt, i.b.x + i.b.w);
	}
	return { top, bottom: bot, left, right: rt };
}

/** Letter band of a group of strokes: median top and bottom (ignores ascenders, descenders and dots). */
export function coreBand(items: Item[]): [number, number] {
	return [median(items.map((i) => i.b.y), 0), median(items.map((i) => i.b.y + i.b.h), 0)];
}

/** Gap between two boxes (0 when they touch or overlap). */
export function boxGap(a: Box, b: Box): number {
	const dx = Math.max(0, a.x - (b.x + b.w), b.x - (a.x + a.w));
	const dy = Math.max(0, a.y - (b.y + b.h), b.y - (a.y + a.h));
	return Math.hypot(dx, dy);
}

/** Is the center of `it` inside box `b` grown by `pad`? */
export function centerIn(it: { b: Box }, b: Box, pad = 0): boolean {
	const cx = it.b.x + it.b.w / 2, cy = it.b.y + it.b.h / 2;
	return cx >= b.x - pad && cx <= b.x + b.w + pad && cy >= b.y - pad && cy <= b.y + b.h + pad;
}

/** A straight horizontal or vertical stroke (a rule, underline, table line or long dash). */
export interface Rule {
	s: Stroke;
	dir: "h" | "v";
	x0: number;
	x1: number;
	y0: number;
	y1: number;
}

export const MIN_RULE = 60; // logical units; a ruled writing line is 50 (a drawing written much bigger or smaller is brought to this size first: layout.ts toNormalSize)

export function asRule(s: Stroke, minLen = MIN_RULE): Rule | null {
	const pts = s.points;
	if (pts.length < 2) return null;
	const dx = Math.abs(pts[pts.length - 1][0] - pts[0][0]);
	const dy = Math.abs(pts[pts.length - 1][1] - pts[0][1]);
	const c = Math.hypot(dx, dy);
	if (c < minLen || c < 0.9 * pathLength(s)) return null;
	const b = pathBox([s]);
	const box = { x0: b.x, x1: b.x + b.w, y0: b.y, y1: b.y + b.h };
	if (dy < 0.15 * dx) return { s, dir: "h", ...box };
	if (dx < 0.15 * dy) return { s, dir: "v", ...box };
	return null;
}

// ---------- page tilt ----------

/**
 * How sharply the points stack into horizontal bands when the page is turned
 * by angle a: points binned by their height across the turned page, counts
 * squared and summed. Lines of writing at the right angle pile into a few
 * tall bins; at the wrong angle each line smears across many. `reach` bounds
 * the points' distance from the origin, which bounds the bins.
 */
function profileSharpness(xs: Float64Array, ys: Float64Array, a: number, bin: number, reach: number): number {
	const c = Math.cos(a), s = Math.sin(a);
	const off = Math.ceil(reach / bin) + 1;
	const bins = new Int32Array(2 * off + 1);
	for (let i = 0; i < xs.length; i++) bins[off + Math.round((ys[i] * c - xs[i] * s) / bin)]++;
	let v = 0;
	for (let k = 0; k < bins.length; k++) v += bins[k] * bins[k];
	return v;
}

/** At most this many pen points go into the tilt search (a dense page is thinned evenly). */
const TILT_POINTS = 12000;

/** Below this tilt a page is left as written: line grouping copes with it and level pages stay untouched. */
const MIN_TILT = 0.75;
/** The best angle must stack the writing this much more sharply than level does (a level page gains under 1.09). */
const MIN_TILT_GAIN = 1.1;
/** A single line of writing is only turned when it slopes this much: its own small slope is no trouble, and a guess from one line is rough. */
const MIN_LINE_TILT = 2.5;

/**
 * The angle (radians) a page's writing slopes by, positive when lines run
 * down to the right, or 0 when it is level. Lines written sloping 2 degrees or
 * more on a free page (and drifting off the rule on a ruled one) are common.
 * The angle is where the writing's horizontal projection profile is sharpest,
 * searched over -8 to +8 degrees. Only writing counts: long straight lines,
 * wavy rules and strokes far taller than a letter (table lines, underlines,
 * sketches) are left out, so a table drawn at an angle does not turn the
 * level text around it. A single line (the writing spans under three letter
 * heights at that angle) is only turned when it slopes steeply.
 */
export function pageTilt(items: Item[], hTyp: number): number {
	const writing = items.filter((i) => i.b.h < 2.5 * hTyp && !(isStraight(i.s) && pathLength(i.s) >= 2 * hTyp) && !isFlatLine(i.s, hTyp, 2 * hTyp));
	const pts = samples(writing.map((i) => i.s), hTyp / 8);
	if (pts.length < 50) return 0;
	// Measured from the middle of the writing, so the bins span the page and no more.
	const n = Math.min(pts.length, TILT_POINTS), stride = pts.length / n;
	const xs = new Float64Array(n), ys = new Float64Array(n);
	let cx = 0, cy = 0;
	for (const [x, y] of pts) (cx += x / pts.length), (cy += y / pts.length);
	let reach = 0;
	for (let i = 0; i < n; i++) {
		const [x, y] = pts[Math.floor(i * stride)];
		(xs[i] = x - cx), (ys[i] = y - cy);
		reach = Math.max(reach, Math.hypot(xs[i], ys[i]));
	}
	const bin = 0.25 * hTyp;
	const level = profileSharpness(xs, ys, 0, bin, reach);
	let best = 0, top = level;
	const tryAngle = (deg: number) => {
		const v = profileSharpness(xs, ys, (deg * Math.PI) / 180, bin, reach);
		if (v > top) (top = v), (best = deg);
	};
	for (let d = -8; d <= 8; d += 0.5) tryAngle(d);
	const coarse = best;
	for (let d = coarse - 0.4; d <= coarse + 0.41; d += 0.1) tryAngle(d);
	if (Math.abs(best) < MIN_TILT || top < MIN_TILT_GAIN * level) return 0;
	const c = Math.cos((best * Math.PI) / 180), sn = Math.sin((best * Math.PI) / 180);
	const across = Array.from(xs, (x, i) => ys[i] * c - x * sn).sort((a, b) => a - b);
	const lines = across[Math.floor(0.9 * (n - 1))] - across[Math.floor(0.1 * (n - 1))] >= 3 * hTyp;
	return lines || Math.abs(best) >= MIN_LINE_TILT ? (best * Math.PI) / 180 : 0;
}

/**
 * The slope (tan of the angle) at which one line's ink stacks most sharply,
 * searched over -10 to +10 degrees, and how much more sharply it stacks there
 * than 3 degrees either way (`gain`: near 1 when the line is too short or too
 * uneven to say). One line's profile peaks where its x-height band lines up,
 * whatever its ascenders, descenders and capitals do.
 */
export function lineSlope(strokes: Stroke[], hTyp: number): { slope: number; gain: number } {
	const all = samples(strokes, hTyp / 8);
	if (all.length < 20) return { slope: 0, gain: 1 };
	// A long line is thinned evenly, like a page in the tilt search.
	const pts = all.length <= 3000 ? all : all.filter((_, i) => i % Math.ceil(all.length / 3000) === 0);
	let cx = 0, cy = 0;
	for (const [x, y] of pts) (cx += x / pts.length), (cy += y / pts.length);
	const xs = new Float64Array(pts.length), ys = new Float64Array(pts.length);
	let reach = 0;
	pts.forEach(([x, y], i) => ((xs[i] = x - cx), (ys[i] = y - cy), (reach = Math.max(reach, Math.hypot(xs[i], ys[i])))));
	const bin = 0.25 * hTyp;
	const level = profileSharpness(xs, ys, 0, bin, reach);
	let best = 0, top = level;
	const tryAngle = (deg: number) => {
		const v = profileSharpness(xs, ys, (deg * Math.PI) / 180, bin, reach);
		if (v > top) (top = v), (best = deg);
	};
	for (let d = -10; d <= 10; d += 0.5) tryAngle(d);
	const coarse = best;
	for (let d = coarse - 0.4; d <= coarse + 0.41; d += 0.1) tryAngle(d);
	const near = Math.max(...[-3, 3].map((d) => profileSharpness(xs, ys, ((best + d) * Math.PI) / 180, bin, reach)));
	return { slope: Math.tan((best * Math.PI) / 180), gain: top / Math.max(1, near) };
}

// ---------- page scale ----------

/**
 * Height of the band that holds half of a line's ink: the pen path's length
 * spread over the heights it crosses, and the shortest run of heights holding
 * half of it. That is about the height of the small letters, in print and
 * joined-up writing alike (a joined-up word is one tall stroke, but most of
 * its ink is in its small letters), and the pen's width plays no part.
 */
export function inkCoreHeight(strokes: Stroke[]): number {
	let y0 = Infinity, y1 = -Infinity;
	for (const s of strokes) for (const [, y] of s.points) (y0 = Math.min(y0, y)), (y1 = Math.max(y1, y));
	if (!(y1 > y0)) return 0;
	const BINS = 128, step = (y1 - y0) / BINS;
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
	let best = BINS, acc = 0, j = 0;
	for (let i = 0; i < BINS; i++) {
		while (j < BINS && acc < total / 2) acc += mass[j++];
		if (acc < total / 2) break;
		best = Math.min(best, j - i);
		acc -= mass[i];
	}
	return best * step;
}

/** The strokes' points scaled by f about the top left of their extent; the pen keeps its width. */
export function scaleStrokes(strokes: Stroke[], f: number): Stroke[] {
	const b = pathBox(strokes);
	return strokes.map((st) => ({ ...st, points: st.points.map(([x, y, p]): Point => [b.x + (x - b.x) * f, b.y + (y - b.y) * f, p]) }));
}

/** The strokes turned by -a about the middle of their extent, so writing that sloped by a is level. */
export function rotateStrokes(strokes: Stroke[], a: number): Stroke[] {
	const b = pathBox(strokes);
	return turnAbout(strokes, a, b.x + b.w / 2, b.y + b.h / 2);
}

/** The strokes turned by -a about (cx, cy). */
export function turnAbout(strokes: Stroke[], a: number, cx: number, cy: number): Stroke[] {
	const c = Math.cos(a), s = Math.sin(a);
	return strokes.map((st) => ({
		...st,
		points: st.points.map(([x, y, p]): Point => [cx + (x - cx) * c + (y - cy) * s, cy + (y - cy) * c - (x - cx) * s, p]),
	}));
}

/**
 * A long, flat, wavy (or straight) line drawn left to right: a hand-drawn
 * separator or underline. It runs at least as far as a rule and three letters,
 * never doubles back, stays within a twelfth of its length up and down, and
 * waves at most twice per letter height of length, or once per its own height
 * of length (a wave's crests are further apart than it is tall, whatever the
 * writing above it: joined-up words make the page's letter height large, and
 * a wave drawn under them may crest more often than twice per letter). A
 * joined-up word as wide (minimum, woven) is taller for its width and turns
 * three or more times per letter height (every m, n, u and w is two turns),
 * about four times per its own height.
 */
export function isFlatLine(s: Stroke, h: number, minLen = MIN_RULE): boolean {
	if (s.points.length < 2) return false;
	const b = pathBox([s]);
	if (b.w < Math.max(minLen, 3 * h) || b.w < 12 * b.h || sidewaysTurns(s, 0.3 * h) !== 0) return false;
	return verticalTurns(s, 0.15 * h) <= Math.max((2 * b.w) / h, b.w / Math.max(b.h, 1e-6));
}
