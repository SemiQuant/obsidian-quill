/**
 * Hand-drawn table and frame geometry. A table is a group of long straight
 * pen lines, horizontal and vertical, that touch or cross. People draw them
 * with or without an outer border, sometimes with only a header line, slanted,
 * wobbly, overshooting or stopping short of each other, one line per stroke or
 * as one continuous box or zigzag. So strokes are first split into straight
 * pieces, pieces that touch are grouped, and each group is checked for a real
 * grid. A group that is just four sides (a box drawn around a note or a
 * sketch) is a frame, not a table.
 * Distances are relative to the typical letter height (hTyp) so the rules hold
 * at any zoom or handwriting size.
 * Pure module (no DOM, no Obsidian).
 */
import { Box, strokesBounds } from "../stroke";
import { Stroke } from "../types";
import { Item, boxGap, median, pathBox } from "./ink";
import { clusterLines } from "./lines";

/** A straight line fitted as y = a + b*x (horizontal) or x = a + b*y (vertical), running from lo to hi along its length. */
export interface Fit {
	a: number;
	b: number;
	lo: number;
	hi: number;
}

interface Seg extends Fit {
	s: Stroke;
	dir: "h" | "v";
}

/** Several pieces of the same drawn line (double-drawn, or drawn in two goes) merged into one. */
interface Line extends Fit {
	strokes: Set<Stroke>;
	len: number;
}

/** A table side: a drawn border line, or (no border) where the other lines end. */
export interface Edge {
	line?: Fit;
	at: number;
}

export interface Table {
	box: Box;
	top: Edge;
	bottom: Edge;
	left: Edge;
	right: Edge;
	rowCuts: Fit[]; // drawn lines between rows, top to bottom
	colCuts: Fit[]; // drawn lines between columns, left to right
	rules: Set<Stroke>;
}

/** Four drawn sides and nothing across: a box around a note or a sketch. */
export interface Frame {
	box: Box;
	rules: Set<Stroke>;
}

const MIN_LINE = 60; // a table line is longer than a ruled writing line (50) is tall
const MAX_SLOPE = 0.2; // about 11 degrees: steeper than that is a drawing, not a table line
const LINE_WORK = 0.8; // share of a stroke that must be straight table lines for the stroke to be one
const SPAN = 0.6; // a real table line runs across most of the table
const BOW = 0.05; // a hand-drawn line may bow this share of its length and still be straight

/** Position of a fitted line at t (y at x for horizontal lines, x at y for vertical ones). */
const posAt = (l: Fit, t: number): number => l.a + l.b * t;

/**
 * Indices of the corner points of a polyline (Ramer-Douglas-Peucker), so a box
 * or zigzag splits into its sides. A piece counts as straight while it strays
 * from its chord by less than eps plus BOW of the chord's length: a line drawn
 * by hand bows more the longer it is.
 */
function corners(pts: number[][], eps: number): number[] {
	const keep = new Uint8Array(pts.length);
	keep[0] = keep[pts.length - 1] = 1;
	const stack: [number, number][] = [[0, pts.length - 1]];
	while (stack.length) {
		const [i, j] = stack.pop()!;
		const [ax, ay] = pts[i], [bx, by] = pts[j];
		const L = Math.hypot(bx - ax, by - ay);
		let far = -1, dmax = eps + BOW * L;
		for (let k = i + 1; k < j; k++) {
			const [px, py] = pts[k];
			const d = L ? Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / L : Math.hypot(px - ax, py - ay);
			if (d > dmax) { dmax = d; far = k; }
		}
		if (far >= 0) {
			keep[far] = 1;
			stack.push([i, far], [far, j]);
		}
	}
	const out: number[] = [];
	keep.forEach((k, i) => k && out.push(i));
	return out;
}

/** Least-squares line through points i..j (cross coordinate on the along coordinate). */
function fitLine(pts: number[][], i: number, j: number, dir: "h" | "v"): Fit {
	const u = dir === "h" ? 0 : 1, w = 1 - u;
	let n = 0, su = 0, sw = 0, suu = 0, suw = 0, lo = Infinity, hi = -Infinity;
	for (let k = i; k <= j; k++) {
		const pu = pts[k][u], pw = pts[k][w];
		n++; su += pu; sw += pw; suu += pu * pu; suw += pu * pw;
		lo = Math.min(lo, pu);
		hi = Math.max(hi, pu);
	}
	const den = n * suu - su * su;
	const b = den ? (n * suw - su * sw) / den : 0;
	return { a: (sw - b * su) / n, b, lo, hi };
}

/**
 * The long horizontal and vertical pieces of a stroke, or none unless the
 * stroke is almost all such pieces (so a curved drawing or a word never counts,
 * while a box, an L or a zigzag of table lines does).
 */
function lineWork(s: Stroke, minLen: number, eps: number): Seg[] {
	const pts = s.points;
	if (pts.length < 2) return [];
	const ks = corners(pts, eps);
	const segs: Seg[] = [];
	let path = 0, straight = 0;
	for (let q = 1; q < ks.length; q++) {
		const i = ks[q - 1], j = ks[q];
		const dx = Math.abs(pts[j][0] - pts[i][0]), dy = Math.abs(pts[j][1] - pts[i][1]);
		const len = Math.hypot(dx, dy);
		path += len;
		if (len < minLen) continue;
		const dir = dy <= MAX_SLOPE * dx ? "h" : dx <= MAX_SLOPE * dy ? "v" : null;
		if (!dir) continue;
		straight += len;
		segs.push({ s, dir, ...fitLine(pts, i, j, dir) });
	}
	return segs.length && straight >= LINE_WORK * path ? segs : [];
}

/** Do a horizontal and a vertical line meet, allowing ends that stop short by up to tol? */
function touches(h: Fit, v: Fit, tol: number): boolean {
	const y = posAt(h, posAt(v, (v.lo + v.hi) / 2));
	const x = posAt(v, y);
	return x >= h.lo - tol && x <= h.hi + tol && y >= v.lo - tol && y <= v.hi + tol;
}

/** Union-find groups of pieces that belong to the same stroke or touch each other. */
function groupSegments(segs: Seg[], tol: number): Seg[][] {
	const parent = segs.map((_, i) => i);
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
	const join = (i: number, j: number) => (parent[find(i)] = find(j));
	for (let i = 0; i < segs.length; i++)
		for (let j = i + 1; j < segs.length; j++) {
			const p = segs[i], q = segs[j];
			if (p.s === q.s) join(i, j);
			else if (p.dir === "h" && q.dir === "v" && touches(p, q, tol)) join(i, j);
			else if (p.dir === "v" && q.dir === "h" && touches(q, p, tol)) join(i, j);
		}
	const groups = new Map<number, Seg[]>();
	segs.forEach((s, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), s]));
	return [...groups.values()];
}

/** Merge pieces of one direction that lie on the same line (closer than `near` across, gap under `gap` along). */
function mergeLines(segs: Seg[], near: number, gap: number): Line[] {
	const lines: Line[] = [];
	const sorted = [...segs].sort((p, q) => posAt(p, (p.lo + p.hi) / 2) - posAt(q, (q.lo + q.hi) / 2));
	for (const s of sorted) {
		const len = s.hi - s.lo, mid = (s.lo + s.hi) / 2;
		const l = lines.find((l) => Math.abs(posAt(l, mid) - posAt(s, mid)) < near && s.lo < l.hi + gap && s.hi > l.lo - gap);
		if (!l) {
			lines.push({ a: s.a, b: s.b, lo: s.lo, hi: s.hi, strokes: new Set([s.s]), len });
			continue;
		}
		const k = len / (l.len + len);
		l.a += (s.a - l.a) * k;
		l.b += (s.b - l.b) * k;
		l.lo = Math.min(l.lo, s.lo);
		l.hi = Math.max(l.hi, s.hi);
		l.len += len;
		l.strokes.add(s.s);
	}
	return lines;
}

/** Bounds of a set of horizontal and vertical lines. */
function extentOf(hs: Line[], vs: Line[]) {
	const xs = [...hs.flatMap((h) => [h.lo, h.hi]), ...vs.map((v) => posAt(v, (v.lo + v.hi) / 2))];
	const ys = [...vs.flatMap((v) => [v.lo, v.hi]), ...hs.map((h) => posAt(h, (h.lo + h.hi) / 2))];
	return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

/**
 * Ends of each line turned by the table's own tilt (the median slope of its
 * lines), so a table drawn at an angle is measured square: otherwise its
 * height would include the drop across its width.
 */
function squared(hs: Line[], vs: Line[]): { h: [number, number][]; v: [number, number][] } {
	const tilt = Math.atan(median([...hs.map((h) => h.b), ...vs.map((v) => -v.b)], 0));
	const cos = Math.cos(tilt), sin = Math.sin(tilt);
	const turn = (x: number, y: number): [number, number] => [x * cos + y * sin, y * cos - x * sin];
	const ends = (pts: [number, number][]) => pts.map(([x, y]) => turn(x, y));
	return {
		h: hs.map((h) => ends([[h.lo, posAt(h, h.lo)], [h.hi, posAt(h, h.hi)]])).map(([p, q]) => [p[0], q[0]]),
		v: vs.map((v) => ends([[posAt(v, v.lo), v.lo], [posAt(v, v.hi), v.hi]])).map(([p, q]) => [p[1], q[1]]),
	};
}

/**
 * Drop lines that do not run across most of the table (an arrow touching a box,
 * the short turns of a zigzag, an underline in a cell), until what is left is stable.
 */
function keepSpanning(hs: Line[], vs: Line[]): [Line[], Line[]] {
	for (let i = 0; i < 5 && hs.length && vs.length; i++) {
		const sq = squared(hs, vs);
		const width = Math.max(...sq.h.map((r) => r[1])) - Math.min(...sq.h.map((r) => r[0]));
		const height = Math.max(...sq.v.map((r) => r[1])) - Math.min(...sq.v.map((r) => r[0]));
		const h2 = hs.filter((_, k) => sq.h[k][1] - sq.h[k][0] >= SPAN * width);
		const v2 = vs.filter((_, k) => sq.v[k][1] - sq.v[k][0] >= SPAN * height);
		if (h2.length === hs.length && v2.length === vs.length) break;
		hs = h2; vs = v2;
	}
	return [hs, vs];
}

/** A stroke of writing as [along, across, size along] some line. */
type Ink = [number, number, number];

/**
 * Where the table ends on one side. If the crossing lines mostly reach past the
 * last line on that side by at least a letter and there is writing out there,
 * that is a row or column without a border; otherwise the last line is the
 * border and the crossing lines just overshoot it.
 * `ink` holds strokes of writing as [along, across, size along] the last line
 * (x, y, width for a horizontal line).
 */
function edge(last: Line, crossing: Line[], side: "lo" | "hi", hTyp: number, ink: Ink[]): Edge {
	const past = crossing.map((c) => {
		const at = posAt(last, posAt(c, side === "lo" ? c.lo : c.hi));
		return side === "lo" ? at - c.lo : c.hi - at;
	});
	const at = median(crossing.map((c) => c[side]), 0);
	const pad = 0.3 * hTyp;
	const beyond = ink.filter(([u, w]) => u > last.lo - pad && u < last.hi + pad && (side === "lo" ? w < posAt(last, u) && w > at - pad : w > posAt(last, u) && w < at + pad));
	// At least a letter's worth of writing, so a descender or two from a line just above or below does not count.
	const written = beyond.reduce((sum, [, , size]) => sum + size, 0);
	if (median(past, 0) >= 0.8 * hTyp && written >= hTyp) return { at };
	return { line: last, at: posAt(last, (last.lo + last.hi) / 2) };
}

/** Turn one group of touching lines into a table grid or a frame, or null if it is neither. */
function gridOf(group: Seg[], hTyp: number, ink: Ink[], inkUpright: Ink[]): Table | Frame | null {
	const near = 0.5 * hTyp; // rows and columns hold text, so lines closer than half a letter are one line
	const gap = hTyp;
	let [hs, vs] = keepSpanning(
		mergeLines(group.filter((s) => s.dir === "h"), near, gap),
		mergeLines(group.filter((s) => s.dir === "v"), near, gap)
	);
	if (!hs.length || !vs.length) return null;
	const e = extentOf(hs, vs);
	const box = { x: e.x0, y: e.y0, w: e.x1 - e.x0, h: e.y1 - e.y0 };
	const cx = (e.x0 + e.x1) / 2, cy = (e.y0 + e.y1) / 2;
	hs = hs.sort((p, q) => posAt(p, cx) - posAt(q, cx));
	vs = vs.sort((p, q) => posAt(p, cy) - posAt(q, cy));
	const rules = new Set([...hs, ...vs].flatMap((l) => [...l.strokes]));
	const top = edge(hs[0], vs, "lo", hTyp, ink), bottom = edge(hs[hs.length - 1], vs, "hi", hTyp, ink);
	const left = edge(vs[0], hs, "lo", hTyp, inkUpright), right = edge(vs[vs.length - 1], hs, "hi", hTyp, inkUpright);
	// Two sides each way that meet at the corners, nothing across: a frame (lines that cross
	// with writing past them, like a #, are the inner lines of a table with no border).
	if (hs.length === 2 && vs.length === 2 && top.line && bottom.line && left.line && right.line) return box.w >= hTyp && box.h >= hTyp ? { box, rules } : null;
	const rowCuts = hs.filter((h) => h !== top.line && h !== bottom.line);
	const colCuts = vs.filter((v) => v !== left.line && v !== right.line);
	if (top.line && top.line === bottom.line) return null;
	if (left.line && left.line === right.line) return null;
	// At least two columns; rows may still come from the text lines (header line only).
	if (colCuts.length < 1) return null;
	if (!rowCuts.length && !(top.line && bottom.line)) return null;
	return { box, top, bottom, left, right, rowCuts, colCuts, rules };
}

/**
 * Where a stroke of writing is (its box's middle across, its median point down,
 * as for Items) and its width, seen along horizontal lines; and the same seen
 * along vertical lines (y, x, height).
 */
function inkOf(s: Stroke): [Ink, Ink] {
	const xs = s.points.map((p) => p[0]), ys = s.points.map((p) => p[1]);
	const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
	const x = (x0 + x1) / 2, y = median(ys, 0);
	return [[x, y, x1 - x0], [y, x, y1 - y0]];
}

export interface Grids {
	tables: Table[];
	frames: Frame[];
	/** Every stroke drawn as straight table-like lines, in a grid or not. */
	lineStrokes: Set<Stroke>;
}

/**
 * Horizontal lines that underline writing rather than rule a table: a stroke
 * that is one straight piece, just under a phrase of writing that spans most
 * of it (the line runs at most a letter and a half past either end), with no
 * vertical line reaching up past it. An underlined heading written right
 * above a table lies closer to the table's top border than a row is tall, so
 * it would join the border and the heading would lose its underline. A table
 * line with writing just above it (a header line, a bottom border) has the
 * column lines or the sides running up through that writing. A top border
 * usually runs the table's width, far past a heading over it; one that happens
 * to be as wide as a line written right on it still has the table's lines
 * hanging from it, and no second line just under it (an underline over a table
 * has the border there). Letter sizes here are the writing's own: a heading is
 * often written bigger than the table's text.
 */
function underlines(segs: Seg[], writing: Box[], hTyp: number): Set<Stroke> {
	const out = new Set<Stroke>();
	for (const g of segs) {
		if (g.dir !== "h" || segs.some((o) => o !== g && o.s === g.s)) continue;
		const y = posAt(g, (g.lo + g.hi) / 2);
		// Strokes standing on the line: their middles above it, their feet within a letter of it.
		const text = writing
			.filter((b) => b.x + b.w / 2 > g.lo - hTyp && b.x + b.w / 2 < g.hi + hTyp && b.y + b.h / 2 < y && b.y + b.h > y - hTyp && b.h < 4 * hTyp)
			.sort((a, b) => a.x - b.x);
		if (!text.length) continue;
		const size = Math.max(hTyp, median(text.map((b) => b.h), hTyp));
		const left = text[0].x, right = Math.max(...text.map((b) => b.x + b.w));
		if (right - left < 0.6 * (g.hi - g.lo) || g.lo < left - 1.5 * size || g.hi > right + 1.5 * size) continue;
		// One phrase: words, not cells spread over columns.
		let end = text[0].x + text[0].w, phrase = true;
		for (const b of text.slice(1)) {
			if (b.x - end > 1.5 * size) phrase = false;
			end = Math.max(end, b.x + b.w);
		}
		const risers = segs.some((v) => v.dir === "v" && posAt(v, y) > g.lo - hTyp && posAt(v, y) < g.hi + hTyp && v.lo < y - hTyp && v.hi > y - hTyp);
		// Only the line nearest the writing underlines it: a table's top border just under that underline does not.
		const mid = (g.lo + g.hi) / 2;
		const level = (o: Seg, lo: number, hi: number) => o.dir === "h" && o.s !== g.s && Math.min(o.hi, g.hi) - Math.max(o.lo, g.lo) > 0.5 * (g.hi - g.lo) && posAt(o, mid) > lo && posAt(o, mid) < hi;
		const nearer = segs.some((o) => level(o, y - hTyp, y));
		const hanging = segs.some((v) => v.dir === "v" && posAt(v, y) > g.lo - hTyp && posAt(v, y) < g.hi + hTyp && Math.abs(v.lo - y) < 1.2 * hTyp);
		const border = hanging && !segs.some((o) => level(o, y, y + 1.2 * hTyp));
		if (phrase && !risers && !nearer && !border) out.add(g.s);
	}
	return out;
}

/**
 * Find hand-drawn tables and frames. hTyp is the typical letter height on the
 * page. Lines that stop up to most of a letter short of the line they should
 * meet still join it. An underline right under a phrase of writing is left
 * out (see underlines), so a heading just above a table keeps it.
 */
export function findGrids(strokes: Stroke[], hTyp: number): Grids {
	const minLen = Math.max(MIN_LINE, 2 * hTyp); // longer than any letter
	const eps = Math.max(3, 0.25 * hTyp); // hand wobble allowed before a line counts as bent
	const pen = strokes.filter((s) => s.tool === "pen");
	let segs = pen.flatMap((s) => lineWork(s, minLen, eps));
	const drawn = new Set(segs.map((g) => g.s));
	const under = underlines(segs, pen.filter((s) => !drawn.has(s)).map((s) => strokesBounds([s])!), hTyp);
	segs = segs.filter((g) => !under.has(g.s));
	const lineStrokes = new Set(segs.map((g) => g.s));
	const ink = pen.filter((s) => !drawn.has(s)).map(inkOf);
	const flat = ink.map((i) => i[0]), upright = ink.map((i) => i[1]);
	const found = groupSegments(segs, 1.2 * hTyp).map((g) => gridOf(g, hTyp, flat, upright));
	const tables = found.filter((t): t is Table => !!t && "rowCuts" in t).sort((a, b) => a.box.y - b.box.y);
	const frames = found.filter((t): t is Frame => !!t && !("rowCuts" in t));
	return { tables, frames, lineStrokes };
}

/** Where a side of the table is at position t along it. */
function sideAt(e: Edge, t: number): number {
	return e.line ? posAt(e.line, t) : e.at;
}

/** Item center: x from its box, y from its median point (robust to descenders poking out of a line above). */
function center(it: Item): [number, number] {
	return [it.b.x + it.b.w / 2, it.midY];
}

/**
 * The items inside the table. A drawn border is a hard limit, so text written
 * just above or below stays out. Without a border, text may poke a little past
 * where the lines end: a third of a letter above or below (less than the gap to
 * a line written above or below), a letter to the sides (words outrun short lines).
 * Two refinements, both from how people write:
 * - a stroke right at the top or bottom (a descender hanging over the border,
 *   a letter on a bowed line) goes with its nearest neighbor that is clearly in or out
 * - a word that runs on past the left or right side is kept whole: strokes
 *   beyond the side join when they sit on a member's line and closer to it
 *   than letters are apart within a word (half a letter; words are further apart)
 */
export function tableMembers<T extends Item>(t: Table, items: T[], hTyp: number): T[] {
	const vPad = 0.3 * hTyp, hPad = hTyp, unsure = 0.3 * hTyp, letterGap = 0.5 * hTyp;
	const depth = (it: Item) => {
		const [x, y] = center(it);
		return Math.min(y - sideAt(t.top, x) + (t.top.line ? 0 : vPad), sideAt(t.bottom, x) + (t.bottom.line ? 0 : vPad) - y);
	};
	const across = (it: Item) => {
		const [x, y] = center(it);
		return x > sideAt(t.left, y) - (t.left.line ? 0 : hPad) && x < sideAt(t.right, y) + (t.right.line ? 0 : hPad);
	};
	const inside = new Set<T>();
	const atEdge: T[] = [], clear: T[] = [];
	for (const it of items) {
		const d = depth(it);
		if (Math.abs(d) <= unsure && across(it)) atEdge.push(it);
		else {
			clear.push(it);
			if (d > 0 && across(it)) inside.add(it);
		}
	}
	for (const it of atEdge) {
		let best: T | null = null, bestGap = letterGap;
		for (const o of clear) {
			const g = boxGap(it.b, o.b);
			if (g < bestGap) { bestGap = g; best = o; }
		}
		if (best ? inside.has(best) : depth(it) > 0) inside.add(it);
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const it of items) {
			if (inside.has(it) || depth(it) <= 0 || across(it)) continue;
			const onLine = [...inside].some((m) => Math.abs(m.midY - it.midY) < 0.5 * hTyp && boxGap(m.b, it.b) < letterGap);
			if (onLine) { inside.add(it); grew = true; }
		}
	}
	return items.filter((it) => inside.has(it));
}

/** Row band and column of an item, counting the drawn lines above and to the left of it. */
function cellIndex(t: Table, x: number, y: number): [number, number] {
	const r = t.rowCuts.filter((c) => posAt(c, x) < y).length;
	const c = t.colCuts.filter((c) => posAt(c, y) < x).length;
	return [r, c];
}

/**
 * y measured from the nearest drawn line above (or below) the item's row band,
 * so the text lines of a slanted table still line up across its columns.
 */
function bandY(t: Table, r: number, x: number, y: number): number {
	const above = r > 0 ? t.rowCuts[r - 1] : t.top.line;
	if (above) return y - posAt(above, x);
	const below = r < t.rowCuts.length ? t.rowCuts[r] : t.bottom.line;
	return below ? y - posAt(below, x) : y;
}

/** An item in a row band: its column (by its middle), and where its pen path starts and ends: x, and the column there. */
type Placed<T> = { it: T; c: number; x0: number; x1: number; lo: number; hi: number };

/** Text lines of some placed items (by their band-relative y), each sorted left to right. */
function linesOf<T extends Item>(es: Placed<T>[], hTyp: number): Placed<T>[][] {
	const byItem = new Map(es.map((e) => [e.it as Item, e]));
	return clusterLines(es.map((e) => e.it), hTyp).map((l) => l.items.map((i) => byItem.get(i)!));
}

/**
 * Split a row band into rows by its text lines, for a table with no lines
 * between body rows. The band may instead be one row whose cells wrap onto two
 * lines: that shows as a one-line cell written halfway down beside them, or
 * (with a border all round, where a single body row is common) as most columns
 * holding just one line.
 */
function splitBand<T extends Item>(band: Placed<T>[], hTyp: number, maybeOneRow: boolean): Placed<T>[][] {
	const rows = linesOf(band, hTyp);
	if (rows.length < 2) return rows;
	const cols = new Map<number, Placed<T>[]>();
	for (const e of band) cols.set(e.c, [...(cols.get(e.c) ?? []), e]);
	const linesIn = new Map([...cols].map(([c, col]) => [c, linesOf(col, hTyp).length]));
	// A one-line cell written halfway down, beside a wrapped cell, makes the band one row.
	if (rows.slice(1, -1).some((r) => r.every((e) => linesIn.get(e.c) === 1))) return [band];
	if (!maybeOneRow) return rows;
	// A wrapped cell adds lines in its own column only; rows add a line in most columns.
	const multi = [...linesIn.values()].filter((n) => n >= 2).length;
	return 2 * multi > cols.size ? rows : [band];
}

/**
 * Keep each word in one cell: a word written across a column line ran past
 * the cell it was started in, and goes there; one whose first letter sits on
 * the line goes to the column holding most of its strokes. Strokes that
 * overlap side to side on a line are pieces of one letter; letters on a line
 * less than half a letter apart are a word (see tableMembers). A letter wholly
 * past a column line joins a word that started before that line only at the
 * word's own letter spacing: a value written in the next cell close after an
 * ID that runs over the line is a new word, and must not be carried into the
 * ID's cell (leaving its own empty) through the ID's last letter.
 */
function wholeWords<T extends Item>(band: Placed<T>[], hTyp: number): void {
	const sorted = [...band].sort((p, q) => p.it.b.x - q.it.b.x);
	const sameLine = (a: Item, b: Item) => Math.abs(a.midY - b.midY) < 0.5 * hTyp;
	const parent = sorted.map((_, i) => i);
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
	// Letters: pieces whose pen paths overlap side to side.
	for (let i = 0; i < sorted.length; i++)
		for (let j = i + 1; j < sorted.length; j++)
			if (sameLine(sorted[i].it, sorted[j].it) && sorted[j].x0 < sorted[i].x1) parent[find(j)] = find(i);
	const letterOf = sorted.map((_, i) => find(i));
	const span = new Map<number, { lo: number; hi: number }>();
	sorted.forEach((e, i) => {
		const sp = span.get(letterOf[i]);
		span.set(letterOf[i], sp ? { lo: Math.min(sp.lo, e.lo), hi: Math.max(sp.hi, e.hi) } : { lo: e.lo, hi: e.hi });
	});
	// Letter spacing: the median gap between neighboring letters on a line, among gaps under the word limit.
	const gaps: number[] = [];
	for (let i = 0; i < sorted.length; i++) {
		const next = sorted.slice(i + 1).find((e, k) => letterOf[i + 1 + k] !== letterOf[i] && sameLine(sorted[i].it, e.it));
		const g = next ? next.it.b.x - (sorted[i].it.b.x + sorted[i].it.b.w) : -1;
		if (g > 0 && g < 0.5 * hTyp) gaps.push(g);
	}
	const letterGap = Math.max(0.25 * hTyp, 1.5 * median(gaps, 0));
	// Words, left to right: the column a word starts in is kept at its root.
	const start = new Map<number, number>([...span].map(([k, sp]) => [k, sp.lo]));
	for (let j = 0; j < sorted.length; j++)
		for (let i = 0; i < j; i++) {
			const a = find(i), b = find(j);
			const gap = boxGap(sorted[i].it.b, sorted[j].it.b);
			if (a === b || !sameLine(sorted[i].it, sorted[j].it) || gap >= 0.5 * hTyp) continue;
			const sp = span.get(letterOf[j])!;
			const past = sp.lo === sp.hi && sp.lo > start.get(a)!;
			if (past && gap >= letterGap) continue;
			parent[b] = a;
			start.set(a, Math.min(start.get(a)!, start.get(b) ?? Infinity));
		}
	const votes = new Map<number, number[]>();
	sorted.forEach((e, i) => {
		const v = votes.get(find(i)) ?? [];
		v[e.c] = (v[e.c] ?? 0) + 1;
		votes.set(find(i), v);
	});
	// The column the word's first letter lies wholly in; else most strokes wins, a tie going to the left.
	const first = new Map<number, number>();
	sorted.forEach((_, i) => first.has(find(i)) || first.set(find(i), i));
	const winner = (root: number) => {
		const sp = span.get(letterOf[first.get(root)!])!;
		const v = votes.get(root)!;
		return sp.lo === sp.hi ? sp.lo : v.reduce((best, n, c) => (best < 0 || n > v[best] ? c : best), -1);
	};
	sorted.forEach((e, i) => (e.c = winner(find(i))));
	// A cell that had letters wholly inside it keeps them rather than end up empty on that line: a
	// value written over the end of an ID that ran into its cell is still the value. (A word that runs
	// on into an empty cell is split there too: a split word is easier to spot than a lost value.)
	const home = (i: number) => (span.get(letterOf[i])!.lo === span.get(letterOf[i])!.hi ? span.get(letterOf[i])!.lo : -1);
	for (let i = 0; i < sorted.length; i++) {
		const col = home(i), it = sorted[i].it;
		if (col < 0 || sorted[i].c === col || sorted.some((o) => o.c === col && sameLine(o.it, it))) continue;
		const back = new Set(sorted.map((_, k) => k).filter((k) => home(k) === col && sameLine(sorted[k].it, it)).map((k) => letterOf[k]));
		sorted.forEach((o, k) => back.has(letterOf[k]) && (o.c = col));
	}
}

// ---------- a row line read once, handed back to its cells ----------

/** A reading of one row line, as the reader gives it (see RecResult): words after correction, characters as read with where they sit. */
export interface RowReading {
	words: { text: string; conf: number }[];
	chars: { c: string; p: number; x0: number; x1: number }[];
}

/**
 * A cell's share of a row reading: its text, the reader's least sure character
 * in it, where the characters it took sit (x), and whether it holds part of a
 * word the reader ran across cells.
 */
export interface CellReading {
	text: string;
	conf: number;
	xs: number[];
	split: boolean;
}

const isSpace = (c: string) => /\s/.test(c);

function editDistance(a: string, b: string): number {
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		prev = cur;
	}
	return prev[b.length];
}

/**
 * How many words as read each corrected word stands for (the correction joins
 * a word split by a stray space), by the closest spelling; null if they cannot
 * be matched up.
 */
function coverage(words: string[], read: string[]): number[] | null {
	const K = words.length, n = read.length;
	if (K === n) return words.map(() => 1);
	if (K > n || !K) return null;
	const cost: number[][] = Array.from({ length: K + 1 }, () => new Array<number>(n + 1).fill(Infinity));
	const from: number[][] = Array.from({ length: K + 1 }, () => new Array<number>(n + 1).fill(-1));
	cost[0][0] = 0;
	for (let k = 1; k <= K; k++)
		for (let i = k; i <= n - (K - k); i++)
			for (let j = k - 1; j < i; j++) {
				if (cost[k - 1][j] === Infinity) continue;
				const c = cost[k - 1][j] + editDistance(read.slice(j, i).join(""), words[k - 1].replace(/\s/g, ""));
				if (c < cost[k][i]) { cost[k][i] = c; from[k][i] = j; }
			}
	const out: number[] = [];
	for (let k = K, i = n; k > 0; i = from[k][i], k--) out.unshift(i - from[k][i]);
	return out;
}

/**
 * Hand a reading of a whole row line back to its cells by where the reader put
 * each character: a character goes to the cell whose strokes it lies on (or
 * the nearest). `ink` holds the x extents of each cell's strokes on the line,
 * the cells in the order they were read. A word the reader ran across two
 * cells is split there at the character boundary when it is really two (the
 * cells' ink stands a word space apart, or the cell on one side holds nothing
 * else on the line: a value written right after an ID that ran over the
 * column line); otherwise it is one word whose strokes were cut at a letter
 * gap, and goes whole to the cell holding most of it. Marks with no letter or
 * digit that lie between cells are dropped (the reader may see a dash where a
 * column line was). A cell gets null when its words could not be placed (a
 * split word whose correction changed its length), so it is read on its own.
 */
export function cellsOfRow(r: RowReading, ink: [number, number][][], hTyp: number): (CellReading | null)[] {
	const out: (CellReading | null)[] = ink.map(() => ({ text: "", conf: 1, xs: [], split: false }));
	let { chars, words } = r;
	// A reader that gives no positions (or read nothing): every cell is read on its own.
	if (!chars?.length) return ink.map(() => null);
	// A dot the reader took for a bullet before the first word is not cell text.
	if (words[0]?.text === "·") {
		const dot = chars.findIndex((ch) => !isSpace(ch.c));
		chars = chars.filter((_, i) => i !== dot);
		words = words.slice(1);
	}
	const read: number[][] = [];
	let run: number[] | null = null;
	chars.forEach((ch, i) => {
		if (isSpace(ch.c)) run = null;
		else if (run) run.push(i);
		else read.push((run = [i]));
	});
	const covers = coverage(
		words.map((w) => w.text),
		read.map((w) => w.map((i) => chars[i].c).join(""))
	);
	if (!covers) return ink.map(() => null);
	// Where each character sits: the cell whose strokes are nearest its middle, and how far off they are.
	const near = chars.map((ch) => {
		const x = (ch.x0 + ch.x1) / 2;
		let cell = 0, d = Infinity;
		ink.forEach((spans, c) => {
			for (const [a, b] of spans) {
				const e = x < a ? a - x : x > b ? x - b : 0;
				if (e < d) { d = e; cell = c; }
			}
		});
		return { cell, d };
	});
	let at = 0;
	const placed = words.map((w, k) => {
		const idx = read.slice(at, (at += covers[k])).flat();
		const stray = !/[\p{L}\p{N}]/u.test(w.text) && idx.every((i) => near[i].d > 0.25 * hTyp);
		return { w, idx: stray ? [] : idx };
	});
	// Cells that some word has characters in.
	const users = ink.map((_, c) => new Set(placed.filter((p) => p.idx.some((i) => near[i].cell === c)).map((p) => p.w)));
	const lo = ink.map((spans) => Math.min(...spans.map((s) => s[0]))), hi = ink.map((spans) => Math.max(...spans.map((s) => s[1])));
	const mid = (i: number) => (chars[i].x0 + chars[i].x1) / 2;
	const add = (c: number, text: string, idx: number[], split: boolean) => {
		const o = out[c];
		if (!o || !text) return;
		o.text = o.text ? `${o.text} ${text}` : text;
		o.conf = Math.min(o.conf, ...idx.map((i) => chars[i].p));
		o.xs.push(...idx.map(mid));
		o.split ||= split;
	};
	for (const { w, idx } of placed) {
		if (!idx.length) continue;
		const cells = idx.map((i) => near[i].cell);
		const majority = (from: number, to: number) => {
			const n = new Map<number, number>();
			for (const c of cells.slice(from, to)) n.set(c, (n.get(c) ?? 0) + 1);
			return [...n].reduce((best, e) => (e[1] > best[1] ? e : best))[0];
		};
		// Pieces of the word between the cell boundaries it is split at. Kept whole, it would go to
		// `home`, leaving empty any other cell only it has characters in.
		const home = majority(0, idx.length);
		const alone = (c: number) => c !== home && users[c].size === 1;
		const cuts = [0];
		for (let i = 1; i < idx.length; i++) {
			const a = cells[i - 1], b = cells[i];
			if (a === b) continue;
			const [l, rt] = a < b ? [a, b] : [b, a];
			if (lo[rt] - hi[l] >= 0.5 * hTyp || alone(a) || alone(b)) cuts.push(i);
		}
		cuts.push(idx.length);
		if (cuts.length === 2) {
			add(home, w.text, idx, false);
			continue;
		}
		// Split the corrected text at the same characters; it must still spell one character per character read.
		const letters = [...w.text].filter((ch) => !isSpace(ch));
		if (letters.length !== idx.length) {
			for (let k = 1; k < cuts.length; k++) out[majority(cuts[k - 1], cuts[k])] = null;
			continue;
		}
		const text = [...w.text];
		let n = 0, piece = "", k = 1;
		for (const ch of text) {
			if (!isSpace(ch) && n === cuts[k]) {
				add(majority(cuts[k - 1], cuts[k]), piece.trim(), idx.slice(cuts[k - 1], cuts[k]), true);
				piece = ""; k++;
			}
			if (!isSpace(ch)) n++;
			piece += ch;
		}
		add(majority(cuts[k - 1], cuts[k]), piece.trim(), idx.slice(cuts[k - 1], cuts[k]), true);
	}
	return out;
}

/**
 * Sort a table's items into cells (rows x columns of items, y made relative to
 * the row's line so cell text clusters cleanly), or null if the grid holds too
 * little to be a table (a crossed box in a drawing, say).
 */
export function tableCells<T extends Item>(t: Table, items: T[], hTyp: number): T[][][] | null {
	let bands: Placed<T>[][] = Array.from({ length: t.rowCuts.length + 1 }, () => []);
	for (const it of items) {
		const [x, y] = center(it);
		const [r, c] = cellIndex(t, x, y);
		// Box and middle both move to the band's frame, so line clustering compares like with like.
		const dy = bandY(t, r, x, y) - y;
		const p = pathBox([it.s]);
		const lo = cellIndex(t, p.x, y)[1], hi = cellIndex(t, p.x + p.w, y)[1];
		bands[r].push({ it: { ...it, midY: y + dy, b: { ...it.b, y: it.b.y + dy } }, c, x0: p.x, x1: p.x + p.w, lo, hi });
	}
	for (const band of bands) wholeWords(band, hTyp);
	// An empty row or column too thin to hold a letter is a line drawn twice, not a cell.
	const cx = t.box.x + t.box.w / 2, cy = t.box.y + t.box.h / 2;
	const ys = [sideAt(t.top, cx), ...t.rowCuts.map((c) => posAt(c, cx)), sideAt(t.bottom, cx)];
	const xs = [sideAt(t.left, cy), ...t.colCuts.map((c) => posAt(c, cy)), sideAt(t.right, cy)];
	bands = bands.filter((b, r) => b.length || ys[r + 1] - ys[r] >= hTyp);
	const used = new Set(bands.flat().map((e) => e.c));
	const cols = xs.slice(1).map((_, c) => c).filter((c) => used.has(c) || xs[c + 1] - xs[c] >= hTyp);
	if (!bands.length || cols.length < 2) return null;
	// Without lines between body rows, the body (or the whole table) is one band: split it by text lines.
	const maybeOneRow = bands.length === 2 && !!t.top.line && !!t.bottom.line;
	const rows = bands.length <= 2 ? [...bands.slice(0, -1), ...splitBand(bands[bands.length - 1], hTyp, maybeOneRow)] : bands;
	const cells = rows.map((row) => cols.map((c) => row.filter((e) => e.c === c).map((e) => e.it)));
	// Most filled cells must hold writing (a stroke at least 0.4 letter tall), not just
	// flat marks: a gel drawn as a box with lanes and bands is not a table of dashes.
	const filled = cells.flat().filter((c) => c.length).length;
	const written = cells.flat().filter((c) => c.some((it) => it.b.h > 0.4 * hTyp)).length;
	return cells.length >= 2 && written >= 2 && 2 * written >= filled ? cells : null;
}
