/**
 * Group strokes into text lines. The one line clusterer used for page text,
 * table cells and anything else that needs lines.
 * Pure module (no DOM, no Obsidian).
 */
import { Item, asRule, coreBand, extent, inkCoreHeight, isFlatLine, isStraight, lineSlope, median, midX, pathBox, pathLength, right } from "./ink";

/** A list mark drawn at the start of a line: a bullet, an empty box, or a box with a tick or cross in it. */
export type MarkKind = "bullet" | "box" | "checked";

export interface TextLine {
	items: Item[];
	top: number;
	bottom: number;
	left: number;
	right: number;
	cy: number;
	heading?: boolean;
	mark?: { kind: MarkKind; x: number };
	/** Lines inside one box, frame or loop share a group: they make a paragraph of their own. */
	group?: number;
	/** Struck-out words: each span (the strike and the strokes under it) reads as one [?]. */
	spans?: Item[][];
}

export function toTextLine(g: Item[], cy?: number): TextLine {
	return {
		items: [...g].sort((a, b) => a.b.x - b.b.x),
		...extent(g),
		cy: cy ?? g.reduce((a, i) => a + i.midY, 0) / g.length,
	};
}

/**
 * Letter size of a group of strokes: the median stroke height, or the page's
 * if that is larger. A title written twice as big has its own scale, so the
 * spacing rules below stretch with it instead of cutting it apart.
 */
function localSize(items: Item[], hTyp: number): number {
	return Math.max(hTyp, Math.min(3 * hTyp, median(items.map((i) => i.b.h), hTyp)));
}

/**
 * Group strokes into text lines (top to bottom), in two passes:
 * 1. bands: strokes whose median y values chain together without a gap
 *    (robust to baseline drift along a line, unlike a running mean);
 * 2. absorb: a small band that touches a bigger line's letter band is a part of
 *    that line split off by the first pass (y/g/p/j/q tails, i/j dots, commas,
 *    colons, a bullet mark written a bit high or low, the capital of a big
 *    title), not a line of its own.
 */
export function clusterLines(items: Item[], hTyp: number): TextLine[] {
	return absorbFragments(chainBands(items, hTyp), hTyp).map((g) => toTextLine(g));
}

/**
 * Split strokes where consecutive median y values jump by more than half a
 * letter height (of the letters in the band so far). Within one line the
 * medians sit inside the x-height band, so they chain; between lines there is
 * at least the interline space.
 */
function chainBands(items: Item[], hTyp: number): Item[][] {
	const sorted = [...items].sort((a, b) => a.midY - b.midY);
	const bands: Item[][] = [];
	let last = -Infinity;
	for (const it of sorted) {
		const band = bands[bands.length - 1];
		const size = band ? localSize([...band, it], hTyp) : hTyp;
		if (!band || it.midY - last > 0.5 * size) bands.push([it]);
		else band.push(it);
		last = it.midY;
	}
	return bands.flatMap((b) => splitStackedLines(b, hTyp));
}

/**
 * Two lines written close together (big letters on tight spacing) can chain
 * through one's tails and the other's dots. Split a band at its widest gap
 * between median y values, among the cuts that leave a real share of the
 * strokes on both sides (a line's own dots or tails are a few strokes), when
 * the two sides' middles are over 1.2 letter heights apart. Halves of one line
 * are within about half a letter height of each other even with baseline
 * drift; two lines are at least a line pitch apart.
 */
function splitStackedLines(band: Item[], hTyp: number): Item[][] {
	const n = band.length; // sorted by midY
	let at = -1, widest = 0;
	for (let i = Math.max(3, Math.ceil(0.25 * n)); i <= n - Math.max(3, Math.ceil(0.25 * n)); i++) {
		const gap = band[i].midY - band[i - 1].midY;
		if (gap > widest) [at, widest] = [i, gap];
	}
	if (at < 0) return [band];
	const upper = band.slice(0, at), lower = band.slice(at);
	const apart = median(lower.map((i) => i.midY), 0) - median(upper.map((i) => i.midY), 0);
	if (apart <= 1.2 * Math.min(localSize(upper, hTyp), localSize(lower, hTyp))) return [band];
	return [...splitStackedLines(upper, hTyp), ...splitStackedLines(lower, hTyp)];
}

/**
 * How far `frag` sits from `line`'s letter band, if it can be a piece of that
 * line the first pass split off; null if it cannot. It must be much smaller
 * (a few strokes against a line of words), lie under the line horizontally (a
 * bullet mark may sit up to two letter heights left of the text), and its
 * strokes' middle must be at the band or just off it: a tail's middle is at
 * the baseline, an i/j dot or apostrophe floats about half an x-height above.
 * The middle of the next line's strokes is at least a letter height further
 * (one more in a paragraph's tightest spacing), so a reach of 0.75 letter
 * heights keeps the two apart. Letter heights here are the line's own.
 * Small marks above the letters (i dots, or the bar of a capital E or T) may
 * sit further up: over a line of short letters the band is only the x-height,
 * and a mark floats a letter height above it. Such marks (dots, or a bar under
 * 0.4 of a letter tall on its pen path and under 1.5 letters wide, over the
 * line's words) reach 1.2 letter heights up: still short of the next line up,
 * whose middle is two letter heights or more away.
 */
function fragmentDistance(frag: Item[], line: Item[], hTyp: number): number | null {
	if (frag.length > Math.max(3, 0.34 * line.length)) return null;
	const size = localSize(line, hTyp);
	const f = extent(frag), l = extent(line);
	if (f.left < l.left - 2 * size || f.right > l.right + size) return null;
	const [top, bottom] = coreBand(line);
	const mid = median(frag.map((i) => i.midY), 0);
	const dist = Math.max(0, mid - bottom, top - mid);
	const paths = frag.map((i) => pathBox([i.s]));
	const dots = paths.every((p) => Math.max(p.w, p.h) < 0.45 * size);
	const bar = f.right - f.left < 1.5 * size && paths.every((p) => p.h < 0.4 * size);
	const mark = mid < top && f.left >= l.left - 0.5 * size && (dots || bar);
	return dist <= (mark ? 1.2 : 0.75) * Math.max(size, bottom - top) ? dist : null;
}

// ---------- writing size ----------

/** Core height (inkCoreHeight) of writing at the size the layout rules are measured at: a ruled page's (logical units). */
export const NORMAL_CORE = 8.3;

/**
 * How many times bigger than normal a page's writing is (`scale`): the core
 * height of its lines of three strokes or more over NORMAL_CORE, or null when
 * there are none. Each stroke votes for its line's core height and the median
 * vote wins, so the lines of words outvote a row of wells or gel bands;
 * strokes as tall as a sketch and long straight or flat lines are left out.
 * The pen's width plays no part, so writing done zoomed in or out on a drawing
 * canvas (the pen keeps its width while the letters shrink or grow) measures
 * as small or big writing. `spacing` is the median distance between the lines
 * in core heights (about 6 in normal writing, at any zoom), or null with one
 * line.
 */
export function writingScale(items: Item[], hTyp: number): { scale: number; spacing: number | null } | null {
	const letters = items.filter((i) => i.b.h < 4 * hTyp && !asRule(i.s, 3 * hTyp) && !isFlatLine(i.s, hTyp, 3 * hTyp));
	const lines = clusterLines(letters, hTyp)
		.filter((l) => l.items.length >= 3)
		.map((l) => ({ l, core: inkCoreHeight(l.items.map((i) => i.s)) }))
		.filter((c) => c.core > 0);
	// A few strokes say too little (cell text, a word or two).
	if (lines.reduce((n, c) => n + c.l.items.length, 0) < 6) return null;
	const core = median(lines.flatMap((c) => c.l.items.map(() => c.core)), NORMAL_CORE);
	// Pieces of one line side by side are not lines apart.
	const gaps = lines.slice(1).map((c, i) => c.l.cy - lines[i].l.cy).filter((g) => g >= 1.5 * core);
	return { scale: core / NORMAL_CORE, spacing: gaps.length ? median(gaps, 0) / core : null };
}

// ---------- lines that slope their own way ----------

/** A line of writing along y = y0 + slope * (x - x0), with the strokes that belong to it. */
export interface LineRun {
	items: Item[];
	x0: number;
	y0: number;
	/** tan of the angle the line runs at, positive when it runs down to the right */
	slope: number;
	/** How much more sharply the line's letters stack at that slope than 3 degrees either way: how sure the slope is. */
	gain: number;
	left: number;
	right: number;
}

/** Writing a letter wide or so: not a dot, not as tall as a sketch, not a long straight or flat line. */
function letterLike(it: Item, h: number): boolean {
	const p = pathBox([it.s]);
	return Math.max(p.w, p.h) >= 0.45 * h && it.b.h < 2.5 * h && !(isStraight(it.s) && pathLength(it.s) >= 2 * h) && !isFlatLine(it.s, h, 2 * h);
}

/** The line y = y0 + slope * (x - x0) through points at a given slope, and their median distance from it. */
function lineThrough(xs: number[], ys: number[], slope: number): { x0: number; y0: number; slope: number; spread: number } {
	const x0 = (Math.min(...xs) + Math.max(...xs)) / 2;
	const y0 = median(ys.map((y, i) => y - slope * (xs[i] - x0)), 0);
	return { x0, y0, slope, spread: median(ys.map((y, i) => Math.abs(y - y0 - slope * (xs[i] - x0))), 0) };
}

/**
 * The line through the strokes' middles at the median slope between strokes a
 * letter or more apart (Theil-Sen), the slopes taken between at most 40 strokes
 * spread along a long line.
 */
function fitLine(items: Item[], h: number): { x0: number; y0: number; slope: number; spread: number } | null {
	const xs = items.map(midX), ys = items.map((i) => i.midY);
	const pick = [...xs.keys()].sort((a, b) => xs[a] - xs[b]).filter((_, k, all) => all.length <= 40 || k % Math.ceil(all.length / 40) === 0);
	const slopes: number[] = [];
	for (const i of pick) for (const j of pick) if (xs[j] - xs[i] >= h) slopes.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
	return slopes.length < 3 ? null : lineThrough(xs, ys, median(slopes, 0));
}

/** Most a line of writing may slope (tan of 10 degrees). */
const MAX_SLOPE = 0.18;

/**
 * Lines of writing traced one by one, whatever their slope: for pages whose
 * lines slope in different directions, which one page angle cannot level.
 * Each letter-sized stroke looks for the nearest one to its right that starts
 * within two and a half letter heights and is level with it, allowing for a
 * slope of up to 10 degrees (along a line the middles of neighboring letters
 * differ by a fraction of a letter, between lines by a line pitch); the two
 * link when each is the other's nearest, or when their middles are within a
 * third of a letter, so where two lines run close only strokes that agree
 * link across. A chain three letter heights long or more whose strokes lie on
 * one straight line is a run, and runs in line with each other are one. Runs
 * ten letter heights long or more are returned, each with the slope at which
 * its letters stack most sharply (lineSlope: a few tall capitals or digits do
 * not sway it) and what lies along it: shorter runs on its line, and the
 * strokes left over (dots, bars, tails, commas, list marks, an underline) that
 * lie nearest its letter band, within 0.75 of a letter of it and not far beyond
 * its ends.
 */
export function lineRuns(items: Item[], hTyp: number): LineRun[] {
	const h = hTyp;
	const letters = items.filter((it) => letterLike(it, h)).sort((a, b) => a.b.x - b.b.x);
	const parent = letters.map((_, i) => i);
	const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
	// Nearest level neighbor on each side; two strokes link when each is the other's.
	const next = letters.map(() => -1), prev = letters.map(() => -1);
	const nextDx = letters.map(() => Infinity), prevDx = letters.map(() => Infinity);
	letters.forEach((a, i) => {
		for (let j = i + 1; j < letters.length; j++) {
			const b = letters[j];
			if (b.b.x - right(a) > 2.5 * h) break; // sorted by left edge: the rest start further right
			const dx = midX(b) - midX(a);
			if (dx <= 0 || Math.abs(b.midY - a.midY) > 0.45 * h + MAX_SLOPE * dx) continue;
			if (dx < nextDx[i]) { next[i] = j; nextDx[i] = dx; }
			if (dx < prevDx[j]) { prev[j] = i; prevDx[j] = dx; }
		}
	});
	next.forEach((j, i) => {
		if (j >= 0 && (prev[j] === i || Math.abs(letters[j].midY - letters[i].midY) <= 0.35 * h)) parent[find(j)] = find(i);
	});
	const groups = new Map<number, Item[]>();
	letters.forEach((it, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), it]));
	type Run = LineRun & { spread: number };
	const fit = (g: Item[]): Run | null => {
		const left = Math.min(...g.map((i) => i.b.x)), rt = Math.max(...g.map(right));
		if (g.length < 3 || rt - left < 3 * h) return null;
		const f = fitLine(g, h);
		return f && Math.abs(f.slope) <= MAX_SLOPE && f.spread <= 0.4 * h ? { items: g, left, right: rt, gain: 1, ...f } : null;
	};
	let runs = [...groups.values()].map(fit).filter((r): r is Run => !!r).sort((a, b) => a.left - b.left);
	const at = (r: Run, x: number) => r.y0 + r.slope * (x - r.x0);
	// Pieces of one line (across a wider gap, or side by side where a stroke had a nearer partner): the shorter one's middle lies on the longer one's line.
	for (let merged = true; merged; ) {
		merged = false;
		for (let i = 0; i < runs.length && !merged; i++)
			for (let j = i + 1; j < runs.length && !merged; j++) {
				const [a, b] = [runs[i], runs[j]];
				if (b.left - a.right > 10 * h) continue;
				const [big, small] = a.items.length >= b.items.length ? [a, b] : [b, a];
				if (Math.abs(at(big, small.x0) - small.y0) > 0.5 * h) continue;
				const m = fit([...a.items, ...b.items]);
				if (m) { runs = runs.filter((r) => r !== a && r !== b).concat(m).sort((p, q) => p.left - q.left); merged = true; }
			}
	}
	const level = (r: Run) => {
		// Bars, dashes and the strokes of an = sign line up at any slope of their own: letters alone say.
		const { slope, gain } = lineSlope(r.items.filter((i) => pathBox([i.s]).h >= 0.4 * h).map((i) => i.s), h);
		Object.assign(r, lineThrough(r.items.map(midX), r.items.map((i) => i.midY), slope), { gain });
	};
	let long = runs.filter((r) => r.items.length >= 6 && r.right - r.left >= 10 * h);
	long.forEach(level);
	// Long pieces of one line, now that their slopes are sure: side by side, their lines meet where they
	// meet; further apart, each one's line runs through the other's middle.
	for (let merged = true; merged; ) {
		merged = false;
		for (let i = 0; i < long.length && !merged; i++)
			for (let j = i + 1; j < long.length && !merged; j++) {
				const [a, b] = [long[i], long[j]];
				const gap = Math.max(a.left, b.left) - Math.min(a.right, b.right), meet = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
				if (gap > 10 * h) continue;
				if (gap <= 2 * h ? Math.abs(at(a, meet) - at(b, meet)) > 0.5 * h : Math.abs(at(a, b.x0) - b.y0) > 0.5 * h || Math.abs(at(b, a.x0) - a.y0) > 0.5 * h) continue;
				const m: Run = { ...a, items: [...a.items, ...b.items], left: Math.min(a.left, b.left), right: Math.max(a.right, b.right) };
				level(m);
				runs = runs.filter((r) => r !== a && r !== b).concat(m);
				long = long.filter((r) => r !== a && r !== b).concat(m);
				merged = true;
			}
	}
	// The rest goes whole to the run whose line it lies on, and a run's reach grows with what it takes:
	// first the short runs on a long run's line (its last word, once the chain broke), then the chains
	// of letters too short to be runs and the strokes on their own (dots, bars, tails, list marks),
	// which go to the nearest run, long or short, within a letter height or so.
	const reach = (r: Run, left: number, rt: number) => left <= r.right + 2 * h && rt >= r.left - 2 * h;
	const join = (r: Run, piece: Item[]) => {
		r.items.push(...piece);
		r.left = Math.min(r.left, ...piece.map((i) => i.b.x));
		r.right = Math.max(r.right, ...piece.map(right));
	};
	let short = runs.filter((r) => !long.includes(r));
	for (let took = true; took; ) {
		took = false;
		short = short.filter((sr) => {
			const owner = long.find((r) => reach(r, sr.left, sr.right) && Math.abs(at(r, sr.x0) - sr.y0) <= 0.8 * h);
			if (owner) { took = true; join(owner, sr.items); }
			return !owner;
		});
	}
	const owners = [...long, ...short];
	const band = new Map(owners.map((r) => [r, median(r.items.map((i) => i.b.h), h)]));
	const owned = new Set(owners.flatMap((r) => r.items)), chained = new Set(letters);
	let pieces = [...[...groups.values()].filter((g) => !owned.has(g[0])), ...items.filter((it) => !owned.has(it) && !chained.has(it)).map((it) => [it])].filter((p) => p.every((it) => it.b.h < 2.5 * h));
	for (let took = true; took && pieces.length; ) {
		took = false;
		pieces = pieces.filter((piece) => {
			const left = Math.min(...piece.map((i) => i.b.x)), rt = Math.max(...piece.map(right));
			const x = (left + rt) / 2, y = median(piece.map((i) => i.midY), 0);
			let best: Run | null = null, bestD = Infinity;
			for (const r of owners) {
				// How far outside the run's letter band (its middle line, half a letter's height either way) the piece lies.
				const d = Math.max(0, Math.abs(y - at(r, x)) - band.get(r)! / 2);
				if (reach(r, left, rt) && d <= 0.75 * h && d < bestD) { best = r; bestD = d; }
			}
			if (best) { took = true; join(best, piece); }
			return !best;
		});
	}
	return long.map(({ spread: _, ...r }) => r);
}

/** Merge small fragments into the neighboring line they belong to. */
function absorbFragments(bands: Item[][], hTyp: number): Item[][] {
	const out = [...bands];
	// Smallest first, so a fragment never absorbs a real line.
	const order = [...out].sort((a, b) => a.length - b.length);
	for (const frag of order) {
		const i = out.indexOf(frag);
		const candidates = [out[i - 1], out[i + 1]]
			.filter((l): l is Item[] => !!l)
			.map((l) => ({ l, dist: fragmentDistance(frag, l, hTyp) }))
			.filter((c): c is { l: Item[]; dist: number } => c.dist !== null)
			.sort((a, b) => a.dist - b.dist);
		if (!candidates.length) continue;
		candidates[0].l.push(...frag);
		out.splice(i, 1);
	}
	return out;
}
