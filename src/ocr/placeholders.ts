/**
 * Ink that is not text, so Quill writes a placeholder instead of guessing:
 * - a sketch (boxes, circles, plots, arrows) becomes one "*[drawing]*" block
 * - a scribble or a struck-out word becomes "[?]" in its line
 * and ink around text that is only decoration (a box or loop drawn around a
 * note or a word) is dropped so the text inside is read.
 * Pure geometry (no DOM). Every size is relative to a measured letter height
 * `h`, so the rules hold at any zoom or handwriting size.
 */
import { Box, distToSegment } from "../stroke";
import { Stroke } from "../types";
import { Item, centerIn, chord, isStraight, median, midX, pathBox, pathLength, samples, sidewaysTurns, verticalTurns } from "./ink";

export const UNKNOWN = "[?]";
export const DRAWING = "*[drawing]*";

const midY = (i: Item) => i.b.y + i.b.h / 2;

// ---------- closed loops ----------

/**
 * How far a stroke turns around the middle of its own box, in full turns. A
 * loop, circle or box drawn in one go turns about once (a little more where it
 * runs past its start); a word, zigzag or line turns far less.
 */
export function winding(s: Stroke): number {
	const b = pathBox([s]);
	const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
	let total = 0, prev: number | null = null;
	for (const [x, y] of s.points) {
		const a = Math.atan2(y - cy, x - cx);
		if (prev !== null) {
			let d = a - prev;
			if (d > Math.PI) d -= 2 * Math.PI;
			if (d < -Math.PI) d += 2 * Math.PI;
			total += d;
		}
		prev = a;
	}
	return Math.abs(total) / (2 * Math.PI);
}

/**
 * Does the stroke leave the middle of its box empty? A loop drawn around something
 * runs along its edge, so none of it enters the middle half of its box either way
 * (an ellipse never does). A joined-up word winds around its own middle as much
 * (o, d and a bowls, a y tail) but its letters run straight through it.
 */
export function isHollow(s: Stroke): boolean {
	const b = pathBox([s]);
	const pts = samples([s], Math.max(0.5, Math.min(b.w, b.h) / 40));
	const x0 = b.x + b.w / 4, x1 = b.x + (3 * b.w) / 4, y0 = b.y + b.h / 4, y1 = b.y + (3 * b.h) / 4;
	return pts.filter(([x, y]) => x > x0 && x < x1 && y > y0 && y < y1).length <= 0.1 * pts.length;
}

/** One hollow stroke that goes all the way around (a circle, ellipse or box), at least `minSize` across both ways. */
export function isClosedLoop(it: Item, minSize: number): boolean {
	const b = pathBox([it.s]);
	// A circle's outline is 0.79 of its box's perimeter, a long flat loop's nearly all of it.
	return Math.min(b.w, b.h) >= minSize && winding(it.s) >= 0.9 && pathLength(it.s) >= 1.5 * (b.w + b.h) && isHollow(it.s);
}

/**
 * Is the point inside the shape a pen path closes (joining its last point to its
 * first)? Counted by winding, so a circle gone round twice, or a loop that runs
 * on past its start, still has an inside.
 */
function insidePath(x: number, y: number, pts: ArrayLike<number>[]): boolean {
	let wind = 0;
	for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
		const [xi, yi] = [pts[i][0], pts[i][1]], [xj, yj] = [pts[j][0], pts[j][1]];
		const cross = (xi - xj) * (y - yj) - (x - xj) * (yi - yj);
		if (yj <= y && yi > y && cross > 0) wind++;
		else if (yj > y && yi <= y && cross < 0) wind--;
	}
	return wind !== 0;
}

/** The strokes a closed loop or frame goes around: centered inside it and not poking far out. */
export function enclosed<T extends Item>(outline: Box, poly: [number, number][] | null, items: T[]): T[] {
	return items.filter((it) => {
		if (!centerIn(it, outline)) return false;
		if (poly && !insidePath(it.b.x + it.b.w / 2, it.b.y + it.b.h / 2, poly)) return false;
		const out = Math.max(0, outline.x - it.b.x) + Math.max(0, it.b.x + it.b.w - outline.x - outline.w) + Math.max(0, outline.y - it.b.y) + Math.max(0, it.b.y + it.b.h - outline.y - outline.h);
		return out < 0.5 * Math.max(it.b.w, it.b.h);
	});
}

/** Share of a stroke's pen points inside an outline: its polygon, or its box when it has none (a frame of four lines). */
export function insideShare(s: Stroke, box: Box, poly: [number, number][] | null): number {
	const inside = s.points.filter(([x, y]) => (poly ? insidePath(x, y, poly) : x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h));
	return inside.length / s.points.length;
}

/** The loop as a polygon (its pen points), for inside tests. */
export function loopPolygon(s: Stroke): [number, number][] {
	return s.points.map((p) => [p[0], p[1]]);
}

// ---------- scribbles ----------

/*
 * A scribble is ink where a word should be that is no word: a zigzag or a coil
 * of loops dense enough that it turns up and down at least six times (turns of
 * over a fifth of a letter). On the eval pages no printed letter stroke turns
 * more than four times (m, w, M, W), and every scribble turns six or more. Joined-up
 * words turn as often (every m, n, u, w is two turns), so shape alone only says
 * "maybe": layout.ts also asks that the stroke stand alone as a word, that the
 * reader cannot read it, and that the line around it is not joined-up writing.
 */
export const SCRIBBLE_TURNS = 6;

/** Shaped like a scribble: word-wide, about a letter band tall, and turning up and down at least six times. */
export function isZigzag(it: Item, h: number): boolean {
	const b = pathBox([it.s]);
	if (b.w < 1.2 * h || b.h < 0.4 * h || b.h > 2.5 * h || b.w > 12 * b.h) return false; // a flat wave is a rule, not a scribble
	return verticalTurns(it.s, 0.2 * h) >= SCRIBBLE_TURNS;
}

/**
 * Striking a word out by going back and forth over it: three or more sideways
 * passes over a letter and a half wide. Letters (and sketches) swing sideways
 * that far at most twice.
 */
export function isCrossOut(it: Item, h: number): boolean {
	return it.b.w >= 1.5 * h && it.b.h < 4 * h && sidewaysTurns(it.s, 1.5 * h) >= 3;
}

/**
 * A single straight line drawn through the middle of a word to strike it out:
 * flat, wider than any letter's bar (t, f, E, a minus sign), at mid-letter
 * height, cutting through at least one letter, with the letters under it
 * spanning most of its length (a dash between two words has none under it).
 * A strike-through runs across whole words: a bar across the two t's of
 * "settle", a t bar that runs on over the next letters or the bar of a serif I
 * sits inside a word that carries on past its ends.
 * Returns the struck strokes, or null.
 */
export function struckBy<T extends Item>(line: T, items: T[], band: [number, number], h: number): T[] | null {
	const b = pathBox([line.s]);
	if (!isStraight(line.s) || b.w < 1.2 * h || b.h > 0.3 * h || b.h > 0.25 * b.w) return null;
	const [top, bot] = band;
	const y = line.midY;
	if (y < top + 0.2 * (bot - top) || y > bot - 0.15 * (bot - top)) return null;
	const under = items.filter((o) => o !== line && midX(o) > b.x && midX(o) < b.x + b.w);
	if (!under.some((o) => o.b.y < y && o.b.y + o.b.h > y)) return null;
	const spanned = Math.max(...under.map((o) => o.b.x + o.b.w)) - Math.min(...under.map((o) => o.b.x));
	if (spanned < 0.5 * b.w) return null;
	const words = wordSpans(items.filter((o) => o !== line), 0.35 * h);
	return words.some(([x0, x1]) => x1 > b.x && x0 < b.x + b.w && (x0 < b.x - 0.6 * h || x1 > b.x + b.w + 0.6 * h)) ? null : under;
}

/** Left and right ends of the words in a line: runs of strokes with less than `gap` between them. */
function wordSpans(items: Item[], gap: number): [number, number][] {
	const out: [number, number][] = [];
	for (const o of [...items].sort((p, q) => p.b.x - q.b.x)) {
		const w = out[out.length - 1];
		if (w && o.b.x <= w[1] + gap) w[1] = Math.max(w[1], o.b.x + o.b.w);
		else out.push([o.b.x, o.b.x + o.b.w]);
	}
	return out;
}

// ---------- sketches ----------

/*
 * Sizes are in letter heights `h`. A letter stroke is at most about 2 h tall and
 * 2.7 h wide (a title written 1.9x larger reaches about 3.5 h, a joined-up word
 * is wider but no taller); the main stroke of a sketch is 4.8-12.7 h.
 */

/** Longer than any body-text letter stroke. */
function isLarge(it: Item, h: number): boolean {
	return Math.max(it.b.w, it.b.h) >= 3 * h;
}

/**
 * Letter size of the writing level with `it` (strokes beside it, sharing its
 * height): a title written big has big letters around it, so its strokes are
 * judged against those rather than the page's body text.
 */
function localLetter(it: Item, items: Item[], h: number): number {
	const near = items.filter(
		(o) => o !== it && o.b.h < 3 * h && o.midY > it.b.y && o.midY < it.b.y + it.b.h && o.b.x < it.b.x + it.b.w + 3 * h && o.b.x + o.b.w > it.b.x - 3 * h
	);
	return Math.max(h, median(near.map((o) => o.b.h), h));
}

/**
 * Where a sketch starts: a shape far bigger than a letter (a box, circle,
 * flask outline, plot axes or curve): taller than four letters, a closed loop
 * three letters across, or over two and a half letters both ways with lots of
 * ink. Straight lines are left out: on their own they are rules, underlines
 * and table borders. It must also be big next to the writing level with it
 * (2.5 times its letters), so a big title's capitals never start a sketch.
 */
function isSeed(it: Item, items: Item[], h: number): boolean {
	if (isStraight(it.s)) return false;
	const tall = it.b.h >= 4 * h && it.b.w >= 1.5 * h;
	const loop = isClosedLoop(it, 3 * h);
	const shape = Math.min(it.b.w, it.b.h) > 2.5 * h && pathLength(it.s) > 8 * h;
	if (!(tall || loop || shape)) return false;
	if (!(Math.max(it.b.w, it.b.h) >= 2.5 * localLetter(it, items, h) && it.b.h >= 1.5 * localLetter(it, items, h))) return false;
	// A round capital of a big title is no taller than four letters; a shape that tall is a sketch (plot axes, the bars of a chart).
	return tall || !inWord(it, items);
}

/**
 * Is the stroke a letter of a word (the round capital of a big title: O, Q, D,
 * C)? Then a letter of the same writing sits right beside it on its baseline:
 * at least a third of its height (a lowercase letter next to a capital), no
 * taller, and within half its height. Labels beside a sketch are far smaller
 * than its outline, or are not on its bottom line.
 */
export function inWord(it: Item, items: Item[]): boolean {
	const hi = it.b.h, base = it.b.y + it.b.h;
	return items.some((o) => {
		if (o === it || o.b.h < hi / 3 || o.b.h > 1.2 * hi || Math.abs(o.b.y + o.b.h - base) > 0.25 * hi) return false;
		const gap = Math.max(o.b.x - (it.b.x + it.b.w), it.b.x - (o.b.x + o.b.w));
		return gap <= 0.5 * hi;
	});
}

/**
 * A round closed loop at least letter sized: a well, a colony, a node. The
 * floor is loose because a page full of wells inflates the letter height;
 * the grid test below is what tells wells from letters.
 */
function isRing(it: Item, h: number): boolean {
	const lo = Math.min(it.b.w, it.b.h), hi = Math.max(it.b.w, it.b.h);
	return lo >= 0.8 * h && hi <= 1.6 * lo && chord(it.s) < 0.2 * hi && pathLength(it.s) > 2 * hi;
}

/** Three or more rings of one size, evenly apart: not touching like letters, not a word gap away. */
function isRingRow(row: Item[]): boolean {
	if (row.length < 3) return false;
	const d = row.map((r) => Math.max(r.b.w, r.b.h)).sort((a, b) => a - b);
	if (d[d.length - 1] > 1.3 * d[0]) return false;
	const gaps = row.slice(1).map((r, i) => r.b.x - (row[i].b.x + row[i].b.w));
	return gaps.every((g) => g >= 0.3 * d[0] && g <= 2 * d[0]);
}

/** At least three rings of one row sit straight above rings of the other. */
function aligned(a: Item[], b: Item[]): boolean {
	return a.filter((r) => b.some((q) => Math.abs(midX(q) - midX(r)) < 0.5 * r.b.w)).length >= 3;
}

/**
 * Rows of rings that form a grid (wells in a plate, tubes in a rack): two or
 * more rows of evenly spaced, same-size rings, with their columns lined up.
 * Written o's and zeros touch their neighbors or sit at random offsets, so
 * lines of text never line up like this.
 */
export function findRingGrid<T extends Item>(items: T[], h: number): T[] {
	const rings = items.filter((i) => isRing(i, h)).sort((a, b) => midY(a) - midY(b));
	const rows: T[][] = [];
	for (const r of rings) {
		const row = rows[rows.length - 1];
		if (row && Math.abs(midY(r) - midY(row[0])) < 0.5 * r.b.h) row.push(r);
		else rows.push([r]);
	}
	const even = rows.map((r) => r.sort((a, b) => a.b.x - b.b.x)).filter(isRingRow);
	const grid = even.filter((row, i) => (i > 0 && aligned(row, even[i - 1])) || (i + 1 < even.length && aligned(row, even[i + 1])));
	return grid.flat();
}

/** A big curved or bent stroke that holds the rest of a sketch (wells in a plate, a curve in axes). */
function isContainer(it: Item, h: number): boolean {
	return isLarge(it, h) && !isStraight(it.s);
}

/**
 * Does the container hold `it`? Its center must be inside the shape the stroke
 * closes with the line between its ends (a box or circle, a flask's outline, the
 * triangle of plot axes), or within a quarter letter of its ink, not merely in
 * its box: a long curve's box takes in everything it bends around.
 */
function holds(container: Item, it: Item, h: number): boolean {
	if (!centerIn(it, container.b, 0.25 * h)) return false;
	const cx = midX(it), cy = midY(it);
	if (insidePath(cx, cy, container.s.points)) return true;
	const p = container.s.points;
	for (let i = 1; i < p.length; i++) if (distToSegment(cx, cy, p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]) <= 0.25 * h) return true;
	return false;
}

// ---------- arrows ----------

/** The path's points thinned to about `step` apart, both ends kept. */
function thin(s: Stroke, step: number): number[][] {
	const out = [s.points[0]];
	for (const p of s.points) if (Math.hypot(p[0] - out[out.length - 1][0], p[1] - out[out.length - 1][1]) >= step) out.push(p);
	const end = s.points[s.points.length - 1];
	if (out[out.length - 1] !== end) {
		if (out.length > 1 && Math.hypot(end[0] - out[out.length - 1][0], end[1] - out[out.length - 1][1]) < step / 2) out.pop();
		out.push(end);
	}
	return out;
}

/** Turn at each inner point of a path, in degrees. */
function bends(pts: number[][]): number[] {
	const out: number[] = [];
	for (let i = 1; i + 1 < pts.length; i++) {
		const a = Math.atan2(pts[i][1] - pts[i - 1][1], pts[i][0] - pts[i - 1][0]);
		const b = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
		let d = Math.abs(b - a);
		if (d > Math.PI) d = 2 * Math.PI - d;
		out.push((d * 180) / Math.PI);
	}
	return out;
}

/**
 * Head strokes at one end of a shaft: short strokes (or one V) that reach its
 * tip and run back from it, on the shaft's side. `tip` is the end point and
 * `dir` the shaft's direction arriving there.
 */
function headAt<T extends Item>(shaft: T, tip: number[], dir: [number, number], items: T[], h: number): T[] {
	return items.filter((o) => {
		if (o === shaft) return false;
		const size = Math.max(o.b.w, o.b.h);
		if (size > 1.5 * h || size < 0.25 * h) return false;
		const d = o.s.points.map((p) => Math.hypot(p[0] - tip[0], p[1] - tip[1]));
		if (Math.min(...d) > 0.35 * h) return false;
		const far = o.s.points[d.indexOf(Math.max(...d))];
		const len = Math.hypot(far[0] - tip[0], far[1] - tip[1]) || 1;
		return -((far[0] - tip[0]) * dir[0] + (far[1] - tip[1]) * dir[1]) / len > 0.25;
	});
}

/**
 * Arrows drawn to point at something (a curved arrow from one note to
 * another): a stroke big enough to start a sketch that curves smoothly (no
 * corner, unlike plot axes or a flask) and is not closed, with a head at one
 * end: one or two short strokes running back from its tip, or the pen turning
 * right back on itself in its last letter of length. An arrow holds nothing;
 * one that is not part of a sketch is a mark, like a star in the margin.
 * Returns each arrow's strokes, shaft first.
 */
export function findArrows<T extends Item>(items: T[], h: number): T[][] {
	const out: T[][] = [];
	for (const it of items) {
		if (!isSeed(it, items, h) || isClosedLoop(it, 0)) continue;
		const pts = thin(it.s, 0.5 * h);
		if (pts.length < 6) continue;
		const ends = 3; // points within about 1.5 letters of either end may turn sharply: a head drawn without lifting the pen
		const turns = bends(pts);
		if (Math.max(...turns.slice(ends - 1, turns.length - ends + 1)) > 40) continue;
		const heads: T[] = [];
		let found = turns.slice(0, ends - 1).some((t) => t > 135) || turns.slice(turns.length - ends + 1).some((t) => t > 135);
		for (const [tip, from] of [
			[pts[pts.length - 1], pts[pts.length - 3]],
			[pts[0], pts[2]],
		]) {
			const len = Math.hypot(tip[0] - from[0], tip[1] - from[1]) || 1;
			const head = headAt(it, tip, [(tip[0] - from[0]) / len, (tip[1] - from[1]) / len], items, h);
			if (head.length && head.length <= 2) {
				heads.push(...head);
				found = true;
			}
		}
		if (found) out.push([it, ...heads]);
	}
	return out;
}

/** True when some point of a comes within tol of b's ink. */
function touches(a: Item, b: Item, tol: number): boolean {
	if (a.b.x > b.b.x + b.b.w + tol || b.b.x > a.b.x + a.b.w + tol || a.b.y > b.b.y + b.b.h + tol || b.b.y > a.b.y + a.b.h + tol) return false;
	const pb = b.s.points;
	for (const [x, y] of a.s.points) {
		if (pb.length === 1 && Math.hypot(x - pb[0][0], y - pb[0][1]) <= tol) return true;
		for (let i = 1; i < pb.length; i++) if (distToSegment(x, y, pb[i - 1][0], pb[i - 1][1], pb[i][0], pb[i][1]) <= tol) return true;
	}
	return false;
}

/** Does `it` belong to the same sketch as `member`? Arrows (`pointers`) hold nothing. */
function joins(it: Item, member: Item, h: number, pointers: Set<Item>): boolean {
	// Inside a big shape: wells in a plate, liquid in a flask, a curve in its axes.
	if (isContainer(member, h) && !pointers.has(member) && holds(member, it, h)) return true;
	// A long line ending at the sketch (an arrow shaft, an axis) or a small mark touching it
	// (an arrowhead, a tick). Letters written next to a sketch keep a gap, so they stay text,
	// and so does a joined-up word: as long as a line, but a letter band tall and not straight.
	const line = isLarge(it, h) && (isStraight(it.s) || it.b.h >= 2 * h);
	return touches(it, member, line ? h : 0.3 * h);
}

/** Grow a sketch from its seed strokes until nothing else joins it (each new member is checked once). */
function grow<T extends Item>(seed: T[], items: T[], used: Set<T>, h: number, pointers: Set<Item>): T[] {
	const g = [...seed];
	seed.forEach((s) => used.add(s));
	for (const queue = [...seed]; queue.length; ) {
		const m = queue.pop()!;
		for (const it of items)
			if (!used.has(it) && joins(it, m, h, pointers)) {
				g.push(it);
				used.add(it);
				queue.push(it);
			}
	}
	return g;
}

function span(g: Item[]): [number, number] {
	return [Math.min(...g.map((i) => i.b.y)), Math.max(...g.map((i) => i.b.y + i.b.h))];
}

/**
 * Sketches that share most of their height are one figure: a plate outline
 * and the wells inside it, or two shapes side by side. Markdown can only
 * stack blocks, so a figure row gets a single placeholder.
 */
function mergeRows<T extends Item>(groups: T[][]): T[][] {
	const out: T[][] = [];
	for (const g of groups) {
		const [t, b] = span(g);
		const row = out.find((o) => {
			const [ot, ob] = span(o);
			return Math.min(b, ob) - Math.max(t, ot) > 0.5 * Math.min(b - t, ob - ot);
		});
		if (row) row.push(...g);
		else out.push([...g]);
	}
	return out.length < groups.length ? mergeRows(out) : out;
}

/**
 * Group the strokes of each sketch, starting from any known sketches (`seeds`);
 * everything else is left for text. `arrows` (from findArrows) never start a
 * sketch and hold nothing, but one that touches a sketch is part of it.
 */
export function findSketches<T extends Item>(items: T[], h: number, seeds: T[][] = [], arrows: T[][] = []): T[][] {
	const used = new Set<T>();
	const pointers = new Set<Item>(arrows.flat());
	const groups = seeds.map((g) => grow(g, items, used, h, pointers));
	const grid = findRingGrid(items.filter((i) => !used.has(i)), h);
	if (grid.length) groups.push(grow(grid, items, used, h, pointers));
	for (const seed of items) if (!used.has(seed) && !pointers.has(seed) && isSeed(seed, items, h)) groups.push(grow([seed], items, used, h, pointers));
	return mergeRows(groups.filter((g) => g.length));
}
