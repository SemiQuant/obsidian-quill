/**
 * The ink of a line checked against its reading, from where the reader put
 * each character it read (RecResult.chars, x in the ink's coordinates), and
 * against the order the strokes were drawn in:
 * - ink it made no character of (a hatch, an X or a spiral over a word, a
 *   word it dropped) must not vanish from the line (unreadInk)
 * - writing scribbled over: an X, a zigzag, loops or hatching drawn over a
 *   word's letters, a coil (drawnOver, hatching, isCoil, isScribbledOver)
 * - a value written over another (overwrites)
 * - a decimal point it dropped between two digits is put back where a dot sits
 *   on the baseline between them (droppedPoints, restorePoints; a table row
 *   reader can call restorePoints on any reading of a run of ink)
 * - an exponent written small and raised after a number (exponents)
 * - a percent sign found from its ink, whatever the reader made of it
 *   (percentSigns, percentFixes: 30% is not "307.")
 * - a one-letter word read as a small round letter that stands as tall as a
 *   digit is that digit (letterAsDigit, loneDigits: "day 9" is not "day a")
 * Pure geometry on the strokes and the reading (no DOM). Sizes are relative to
 * a measured letter height `h`.
 */
import { Box } from "../stroke";
import { Stroke } from "../types";
import { Item, isStraight, median, midX, pathBox, right, samples } from "./ink";
import { winding } from "./placeholders";
import type { RecChar } from "./recognizer";

/** The characters read, spaces left out. */
export function letters(chars: RecChar[]): RecChar[] {
	return chars.filter((c) => !/\s/.test(c.c));
}

const center = (c: RecChar) => (c.x0 + c.x1) / 2;

/**
 * Typical distance between neighboring characters of one word in a reading
 * (the model puts out a character per letter, so this is about a letter's
 * advance). `fallback` when the reading has no two characters side by side.
 */
export function charPitch(chars: RecChar[], fallback: number): number {
	const steps: number[] = [];
	for (let i = 1; i < chars.length; i++) if (!/\s/.test(chars[i].c) && !/\s/.test(chars[i - 1].c)) steps.push(center(chars[i]) - center(chars[i - 1]));
	return steps.length >= 2 ? median(steps, fallback) : fallback;
}

// ---------- strokes drawn over strokes ----------

type Pt = [number, number];

const side = (a: Pt, b: Pt, c: Pt) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));

/**
 * Where segment ab crosses segment cd at a real angle (over 25 degrees), or
 * null. A stroke that runs back along another (a retraced stem, a hook over
 * its stem) wavers across it at a shallow angle, which is no crossing.
 */
function crossAt(a: Pt, b: Pt, c: Pt, d: Pt): Pt | null {
	if (!(side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0)) return null;
	const ux = b[0] - a[0], uy = b[1] - a[1], vx = d[0] - c[0], vy = d[1] - c[1];
	const det = ux * vy - uy * vx;
	if (Math.abs(det) < 0.42 * Math.hypot(ux, uy) * Math.hypot(vx, vy)) return null;
	const t = ((c[0] - a[0]) * vy - (c[1] - a[1]) * vx) / det;
	return [a[0] + t * ux, a[1] + t * uy];
}

/** Crossing points more than `apart` from each other, counted once each. */
function distinct(pts: Pt[], apart: number): number {
	const kept: Pt[] = [];
	for (const p of pts) if (kept.every((k) => Math.hypot(k[0] - p[0], k[1] - p[1]) > apart)) kept.push(p);
	return kept.length;
}

/** Places where two pen paths cross each other (sampled about `step` apart, crossings closer than 3 steps counted once). */
export function crossings(a: Stroke, b: Stroke, step: number): number {
	const p = samples([a], step), q = samples([b], step);
	const at: Pt[] = [];
	for (let i = 1; i < p.length; i++)
		for (let j = 1; j < q.length; j++) {
			const x = crossAt(p[i - 1], p[i], q[j - 1], q[j]);
			if (x) at.push(x);
		}
	return distinct(at, 3 * step);
}

/** Places where a pen path crosses itself. */
export function selfCrossings(s: Stroke, step: number): number {
	const p = samples([s], step);
	const at: Pt[] = [];
	for (let i = 1; i < p.length; i++)
		for (let j = i + 2; j < p.length; j++) {
			const x = crossAt(p[i - 1], p[i], p[j - 1], p[j]);
			if (x) at.push(x);
		}
	return distinct(at, 3 * step);
}

const boxesMeet = (a: Item, b: Item) => a.b.x <= right(b) && b.b.x <= right(a) && a.b.y <= b.b.y + b.b.h && b.b.y <= a.b.y + a.b.h;

/**
 * Is a group of strokes scribbled over rather than written? Writing barely
 * crosses itself: a t or an x crosses once, a joined-up word's loops each
 * once. Scribbling out goes over the same place again and again:
 * - a stroke across the group (X, zigzag, loops or a line over the letters)
 *   crosses the other letter-sized strokes three or more times, or hatching
 *   strokes cross each other that often
 * - a coil winds around its own middle twice or more (a spiral)
 * - in printed writing, one stroke crosses itself three or more times (loops
 *   run together); a joined-up word with many loops can do that too
 */
export function isScribbledOver(g: Item[], h: number, print: boolean): boolean {
	return g.some((s) => drawnOver(s, g, h) || isCoil(s, h) || (print && selfCrossings(s.s, 0.1 * h) >= 3));
}

/**
 * A coil: one stroke about a letter or two across that winds around its own
 * middle twice or more (a spiral). Letters wind once at most (an o, a 0, an @
 * about 1.3 times), and a loop drawn around a word is far wider.
 */
export function isCoil(s: Item, h: number): boolean {
	const p = pathBox([s.s]);
	return Math.min(p.w, p.h) >= 0.5 * h && Math.max(p.w, p.h) <= 3 * h && winding(s.s) >= 2;
}

/** A stroke of a letter's size or more (not a dot, a flat bar or a dash). */
function letterSized(it: Item, h: number): boolean {
	const p = pathBox([it.s]);
	return Math.max(p.w, p.h) >= 0.3 * h && p.h >= 0.15 * h;
}

/**
 * Is `s` drawn over other writing: at least a letter wide (not a level
 * straight line, which strikes a word through and is judged by struckBy), and
 * crossing the letter-sized strokes it lies over (their middles within its
 * width) at three places or more? An X, a zigzag, loops or hatching over a
 * word cross its letters again and again; a letter crosses its neighbors once
 * at most, and in cramped writing only where their edges overlap.
 */
export function drawnOver(s: Item, items: Item[], h: number): boolean {
	const p = pathBox([s.s]);
	if (p.w < 0.8 * h || !letterSized(s, h) || (isStraight(s.s) && p.h <= 0.3 * h)) return false;
	let n = 0;
	for (const o of items) {
		if (o === s || !boxesMeet(s, o) || !letterSized(o, h)) continue;
		const q = pathBox([o.s]), mid = q.x + q.w / 2;
		if (mid > p.x && mid < p.x + p.w && (n += crossings(s.s, o.s, 0.1 * h)) >= 3) return true;
	}
	return false;
}

/**
 * Hatching: six or more short straight strokes crossing each other at six
 * places or more (a # has four strokes, an asterisk three). Returns each
 * patch of hatching's strokes.
 */
export function hatching<T extends Item>(items: T[], h: number): T[][] {
	const lines = items.filter((i) => isStraight(i.s) && letterSized(i, h));
	const out: T[][] = [];
	const seen = new Set<T>();
	for (const start of lines) {
		if (seen.has(start)) continue;
		// Strokes linked by crossings.
		const group = [start];
		let crossed = 0;
		seen.add(start);
		for (let k = 0; k < group.length; k++)
			for (const o of lines) {
				if (o === group[k] || !boxesMeet(group[k], o)) continue;
				const n = crossings(group[k].s, o.s, 0.1 * h);
				if (!n) continue;
				if (!group.includes(o) || group.indexOf(o) > k) crossed += n;
				if (!seen.has(o)) { seen.add(o); group.push(o); }
			}
		if (group.length >= 6 && crossed >= 6) out.push(group);
	}
	return out;
}

// ---------- writing over writing ----------

/**
 * Values written over (a correction written on top of the old value, rather
 * than crossed out beside it): going through the strokes in the order they
 * were drawn, the pen jumps back to the left and writes a second layer of
 * letters over ink already there, on the same baseline. Both layers are about
 * a word wide (two characters or more, at least a letter and a bit and at
 * most six letters across, and within a factor of 1.7 of each other), the new
 * one lies over the old one (sharing at least 70% of the narrower one's
 * width), and their letters cross each other at two places or more. Letters
 * drawn in several strokes (E, t, X) go back over one character, not two, and
 * an i dot, t bar or the second stroke of an x added after a joined-up word is
 * no layer of letters. An X or hatching drawn over a word is one character
 * wide in this sense (its strokes overlap), so it is left to drawnOver.
 * Returns each overwrite as [old strokes, new strokes].
 */
export function overwrites<T extends Item>(items: T[], order: (it: T) => number, h: number): [T[], T[]][] {
	const seq = [...items].sort((a, b) => order(a) - order(b));
	const out: [T[], T[]][] = [];
	let reach = -Infinity;
	for (let k = 0; k < seq.length; k++) {
		const s = seq[k];
		const before = seq.slice(0, k).filter((o) => letterSized(o, h));
		if (letterSized(s, h) && before.length && s.b.x < reach - 0.8 * h) {
			// The new layer: strokes drawn from here on over ink already there, and the letters that
			// carry on right after them (a longer word written over a shorter one).
			const left = Math.min(...before.map((o) => o.b.x));
			let m = k, end = right(s);
			const goesOn = (o: T) => midX(o) <= reach + 0.25 * h || (o.b.x <= end + 0.3 * h && o.b.x <= reach + 0.3 * h);
			while (m < seq.length && midX(seq[m]) >= left - 0.5 * h && goesOn(seq[m])) end = Math.max(end, right(seq[m++]));
			const layer = seq.slice(k, m);
			const [nx0, nx1] = span(layer.filter((o) => letterSized(o, h)));
			const old = before.filter((o) => right(o) > nx0 && o.b.x < nx1);
			if (old.length) {
				const [ox0, ox1] = span(old);
				const [wo, wn] = [ox1 - ox0, nx1 - nx0];
				const shared = Math.min(ox1, nx1) - Math.max(ox0, nx0);
				// Counted last and lazily: crossings are costly, and hatching makes many candidates.
				const crossedTwice = () => {
					let n = 0;
					for (const o of old) for (const q of layer) if (letterSized(q, h) && boxesMeet(o, q) && (n += crossings(o.s, q.s, 0.1 * h)) >= 2) return true;
					return false;
				};
				const word = (g: T[]) => glyphs(g.filter((o) => letterSized(o, h))) >= 2;
				// On the same line: the next line written below and run into this one is no layer. Their strokes'
				// middles agree, or their letters' boxes match top and bottom (a short value's strokes are few and of
				// different shapes: the 7 and 2 of 7.2 against the 7 and 4 of 7.4; letters of a cramped word that run
				// into each other have tails and tall letters of their own).
				const letterLayer = layer.filter((o) => letterSized(o, h));
				const top = (g: T[]) => Math.min(...g.map((o) => o.b.y)), foot = (g: T[]) => Math.max(...g.map((o) => o.b.y + o.b.h));
				const sameBox = Math.abs(top(old) - top(letterLayer)) < 0.35 * h && Math.abs(foot(old) - foot(letterLayer)) < 0.35 * h;
				const level = Math.abs(median(old.map((o) => o.midY), 0) - median(letterLayer.map((o) => o.midY), 0)) < 0.35 * h || sameBox;
				const sized = Math.min(wo, wn) >= 1.2 * h && Math.max(wo, wn) <= Math.min(1.7 * Math.min(wo, wn), 6 * h);
				if (word(old) && word(layer) && level && sized && shared >= 0.7 * Math.min(wo, wn) && crossedTwice()) {
					out.push([old, layer]);
					reach = Math.max(reach, end);
					k = m - 1;
					continue;
				}
			}
		}
		reach = Math.max(reach, right(s));
	}
	return out;
}

/** How many characters side by side: runs of strokes whose pen paths overlap sideways. */
function glyphs(items: Item[]): number {
	let n = 0, reach = -Infinity;
	for (const p of items.map((i) => pathBox([i.s])).sort((a, b) => a.x - b.x)) {
		if (p.x > reach) n++;
		reach = Math.max(reach, p.x + p.w);
	}
	return n;
}

// ---------- decimal points ----------

/** Under a fifth of a letter both ways on its pen path: a dot (a fat pen still makes a dot). */
const isDot = (it: Item, h: number) => {
	const p = pathBox([it.s]);
	return Math.max(p.w, p.h) < 0.2 * h;
};

/** Gap between the pen paths of two strokes' boxes (0 when they overlap). */
const pathGap = (a: Item, b: Item) => {
	const p = pathBox([a.s]), q = pathBox([b.s]);
	return Math.hypot(Math.max(0, p.x - q.x - q.w, q.x - p.x - p.w), Math.max(0, p.y - q.y - q.h, q.y - p.y - p.h));
};

/**
 * Decimal points the reader dropped: two digits read side by side (no
 * character between them, not even a space) with a dot drawn on the baseline
 * between them. The dot must sit between the two digits' places in the
 * reading, low in the digits' height (a period, not a multiplication dot or
 * the top of a colon), with nothing above it (a colon). The digits' height is
 * taken from the strokes under the two characters. Returns the index in
 * `chars` of each first digit.
 */
export function droppedPoints(chars: RecChar[], items: Item[], h: number): number[] {
	const out: number[] = [];
	const dots = items.filter((i) => isDot(i, h));
	if (!dots.length) return out;
	const marks = items.filter((i) => !isDot(i, h));
	for (let i = 0; i + 1 < chars.length; i++) {
		const [a, b] = [chars[i], chars[i + 1]];
		if (!/\d/.test(a.c) || !/\d/.test(b.c)) continue;
		const [ca, cb] = [center(a), center(b)];
		const digits = marks.filter((m) => (m.b.x <= ca && right(m) >= ca) || (m.b.x <= cb && right(m) >= cb));
		if (!digits.length) continue;
		const top = median(digits.map((m) => m.b.y), 0), bot = median(digits.map((m) => m.b.y + m.b.h), 0), tall = bot - top;
		// A point stands on its own in the gap between the digits (a piece of a 4 or a 7 touches the rest of it).
		const dot = dots.find((d) => {
			const cx = d.b.x + d.b.w / 2, cy = d.b.y + d.b.h / 2;
			return cx > ca && cx < cb && cy >= bot - 0.3 * tall && cy <= bot + 0.25 * tall && marks.every((m) => pathGap(m, d) > 0.1 * h);
		});
		if (!dot) continue;
		// A number the reader read with a point has no second one to put back.
		let w0 = i, w1 = i + 1;
		while (w0 > 0 && !/\s/.test(chars[w0 - 1].c)) w0--;
		while (w1 + 1 < chars.length && !/\s/.test(chars[w1 + 1].c)) w1++;
		if (chars.slice(w0, w1 + 1).some((c) => /[.,]/.test(c.c))) continue;
		// A colon's upper dot sits above it.
		if (dots.some((d) => d !== dot && Math.abs(d.b.x + d.b.w / 2 - (dot.b.x + dot.b.w / 2)) < 0.3 * h && d.b.y + d.b.h < dot.b.y - 0.2 * tall)) continue;
		out.push(i);
	}
	return out;
}

/**
 * Put back decimal points the reader dropped (see droppedPoints) into its
 * text ("2250" becomes "22.50"; see fixChars).
 */
export function restorePoints(text: string, chars: RecChar[], items: Item[], h: number): string {
	const at = droppedPoints(chars, items, h);
	return at.length ? fixChars(text, chars, (i) => (at.includes(i) ? `${chars[i].c}.` : undefined)) : text;
}

/**
 * Change characters of a reading in its text: `fix` gives what the character
 * at an index of `chars` becomes ("" drops it; undefined leaves it). The
 * reading's words may have been corrected since the characters were read, so
 * a change goes into a word that still reads exactly as its characters did,
 * at the same place or else the only word that reads like it; a word the
 * correction changed is left as it is.
 */
export function fixChars(text: string, chars: RecChar[], fix: (i: number) => string | undefined): string {
	// The raw words, and the same with the changes made.
	const raw: string[] = [], fixed: string[] = [];
	let cur = "", out = "";
	chars.forEach((c, i) => {
		if (/\s/.test(c.c)) {
			if (cur) { raw.push(cur); fixed.push(out); }
			cur = out = "";
			return;
		}
		cur += c.c;
		out += fix(i) ?? c.c;
	});
	if (cur) { raw.push(cur); fixed.push(out); }
	const words = text.split(" ");
	raw.forEach((w, k) => {
		if (w === fixed[k]) return;
		// The same word at the same place, or else the only word that reads like it.
		if (words.length === raw.length && words[k] === w) words[k] = fixed[k];
		else if (words.filter((x) => x === w).length === 1 && raw.filter((x) => x === w).length === 1) words[words.indexOf(w)] = fixed[k];
	});
	return words.filter(Boolean).join(" ");
}

// ---------- lone digits read as letters ----------

/** Strokes whose pen paths overlap or touch sideways: one character each, left to right (dots left out). */
export function glyphRuns<T extends Item>(items: T[], h: number): { items: T[]; p: Box }[] {
	const runs: { items: T[]; p: Box }[] = [];
	for (const it of items.filter((i) => !isDot(i, h)).sort((a, b) => pathBox([a.s]).x - pathBox([b.s]).x)) {
		const g = runs[runs.length - 1];
		const p = pathBox([it.s]);
		if (g && p.x <= g.p.x + g.p.w + 0.08 * h) {
			g.items.push(it);
			g.p = pathBox(g.items.map((i) => i.s));
		} else runs.push({ items: [it], p });
	}
	return runs;
}

/** Small letters with no ascender or descender, and capitals and digits with none below the line. */
const SHORT = /^[acemnorsuvwxz]+$/;
const TALL = /^[A-PR-Z0-9]+$/;
/** Round small letters the reader takes digits for: a 9 or a 4 for an a (in some hands a closed bowl with a short tail), a 0 for an o. */
const ROUND = /^[aogq]$/;

/**
 * The biggest closed loop along one stroke: a stretch of its pen path that
 * comes back within `close` of where it started after going round a shape at
 * least `min` across. Returns the loop's box, or null.
 */
function loopOf(s: Item["s"], close: number, min: number): Box | null {
	const pts = samples([s], close / 2);
	let best: Box | null = null;
	for (let i = 0; i < pts.length; i++)
		for (let j = pts.length - 1; j > i + 4; j--) {
			if (Math.hypot(pts[j][0] - pts[i][0], pts[j][1] - pts[i][1]) > close) continue;
			let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
			for (let k = i; k <= j; k++) { x0 = Math.min(x0, pts[k][0]); y0 = Math.min(y0, pts[k][1]); x1 = Math.max(x1, pts[k][0]); y1 = Math.max(y1, pts[k][1]); }
			if (x1 - x0 >= min && y1 - y0 >= min && (!best || (x1 - x0) * (y1 - y0) > best.w * best.h)) best = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
			break;
		}
	return best;
}

/**
 * What digit a one-letter word read as a small round letter (a, o, g, q) is,
 * when its ink says it is no small letter: it stands on the line's baseline
 * as tall as its digits and capitals (at least 1.3 times the height of its
 * small letters, or 0.85 of its capitals and digits when it has no small
 * letters to go by). The author's 9 is a closed bowl with a short straight
 * tail, an a's shape at a digit's height, and the reader is sure it is "a";
 * "day 9" becomes "day a", a count that silently disappears (and her 4, a
 * closed triangle with a bar and a short stem, can be read as "a" too). Then:
 * - a closed bowl in the upper part with a tail below it, in one or two
 *   strokes: 9
 * - a closed triangle most of the way down with a stem below it on the right
 *   only (a capital A has a leg on the left too), in two or three strokes: 4
 * - one closed ring the full height: 0
 * - anything else: null, left as read
 * Tall and short are measured against the line's own letters, so a line in
 * capitals (whose letters are all tall) compares with its capitals and digits.
 * `glyph` is the letter's strokes, `line` the rest of its line, `read` the
 * line's characters (to tell its small letters from its capitals and digits).
 */
export function letterAsDigit(c: string, glyph: Item[], line: Item[], read: RecChar[], h: number): string | null {
	if (!ROUND.test(c)) return null;
	const strokes = glyph.filter((i) => !isDot(i, h));
	if (!strokes.length || strokes.length > 3) return null;
	const g = pathBox(strokes.map((i) => i.s));
	// The line's characters (runs of strokes) by what was read over them: small letters, and capitals and digits.
	const short: number[] = [], tall: number[] = [], feet: number[] = [];
	let joined = 0;
	for (const r of glyphRuns(line, h)) {
		const t = letters(read).filter((ch) => center(ch) >= r.p.x - 0.1 * h && center(ch) <= r.p.x + r.p.w + 0.1 * h).map((ch) => ch.c).join("");
		if (!t) continue;
		if (SHORT.test(t)) short.push(r.p.h);
		if (TALL.test(t)) tall.push(r.p.h);
		if (SHORT.test(t) || TALL.test(t)) feet.push(r.p.y + r.p.h);
		if (t.length > 1 && /^\p{Ll}+$/u.test(t)) joined++;
	}
	let base = median(feet, NaN), xh = median(short, 0);
	// In joined-up writing the band holding half the line's ink is its small letters (words measure taller one by one).
	const band = inkBand(line.filter((i) => !isDot(i, h)).map((i) => i.s));
	if (!short.length && !tall.length) {
		// Joined-up words with tall letters or tails in each.
		if (!band) return null;
		[xh, base] = [band[1] - band[0], band[1]];
	} else if (short.length && band && joined) xh = Math.min(xh, band[1] - band[0]);
	// Standing on the line, not hanging below it (a g, q or y).
	if (g.y + g.h > base + 0.25 * (xh || 0.6 * median(tall, 0))) return null;
	const rise = base - g.y;
	// As tall as the line's capitals and digits counts too, when it rises well over its small letters.
	const capital = tall.length > 0 && g.h >= 0.85 * median(tall, 0);
	const isTall = xh ? (rise >= 1.3 * xh || (capital && rise >= 1.15 * xh)) && g.h >= 1.2 * xh : capital;
	if (!isTall) return null;
	const loops = strokes.map((i) => loopOf(i.s, 0.15 * g.h, 0.25 * g.h)).filter((b): b is Box => !!b);
	const bowl = loops.sort((a, b) => b.w * b.h - a.w * a.h)[0];
	if (!bowl || bowl.y > g.y + 0.2 * g.h || bowl.w < 0.4 * g.w) return null;
	if (c === "o") return strokes.length === 1 && bowl.h >= 0.8 * g.h ? "0" : null;
	const bottom = (bowl.y + bowl.h - g.y) / g.h;
	// A 9: a bowl at the top with a tail well below it, in one stroke or two.
	if (bottom <= 0.72 && strokes.length <= 2) return "9";
	// A 4: a closed triangle most of the way down with a stem below it on the right, nothing on the left (an A's leg).
	const under = samples(strokes.map((i) => i.s), 0.05 * g.h).filter(([, y]) => y > bowl.y + bowl.h + 0.08 * g.h);
	const mid = bowl.x + bowl.w / 2;
	if (bottom > 0.6 && bottom < 0.92 && strokes.length >= 2 && under.length && under.every(([x]) => x > mid)) return "4";
	return null;
}

/** The band of heights holding half of the strokes' ink (by pen-path length): [top, bottom], or null. */
function inkBand(strokes: Item["s"][]): [number, number] | null {
	let y0 = Infinity, y1 = -Infinity;
	for (const s of strokes) for (const [, y] of s.points) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
	if (!(y1 > y0)) return null;
	const BINS = 64, step = (y1 - y0) / BINS;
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
	if (!(total > 0)) return null;
	let best: [number, number] | null = null, acc = 0, j = 0;
	for (let i = 0; i < BINS; i++) {
		while (j < BINS && acc < total / 2) acc += mass[j++];
		if (acc < total / 2) break;
		if (!best || j - i < best[1] - best[0]) best = [i, j];
		acc -= mass[i];
	}
	return best && [y0 + best[0] * step, y0 + best[1] * step];
}

/**
 * One-letter words of a reading that are digits (see letterAsDigit): what
 * each such character of `chars` becomes. The letter's strokes are the
 * character-sized run of strokes under it, which must hold no other
 * character read.
 */
export function loneDigits(chars: RecChar[], items: Item[], h: number): Map<number, string> {
	const fix = new Map<number, string>();
	const runs = glyphRuns(items, h);
	chars.forEach((ch, i) => {
		if (!ROUND.test(ch.c) || (chars[i - 1] && !/\s/.test(chars[i - 1].c)) || (chars[i + 1] && !/\s/.test(chars[i + 1].c))) return;
		const x = center(ch);
		const run = runs.filter((r) => x >= r.p.x - 0.2 * h && x <= r.p.x + r.p.w + 0.2 * h).sort((a, b) => Math.abs(a.p.x + a.p.w / 2 - x) - Math.abs(b.p.x + b.p.w / 2 - x))[0];
		if (!run || letters(chars).some((o) => o !== ch && center(o) > run.p.x && center(o) < run.p.x + run.p.w)) return;
		// The run's dots go with it (none expected on a digit, but a stray tap does no harm).
		const dotX = (it: Item) => {
			const p = pathBox([it.s]);
			return p.x + p.w / 2;
		};
		const glyph = items.filter((it) => run.items.includes(it) || (isDot(it, h) && dotX(it) > run.p.x && dotX(it) < run.p.x + run.p.w));
		const d = letterAsDigit(ch.c, glyph, items.filter((it) => !glyph.includes(it)), chars, h);
		if (d) fix.set(i, d);
	});
	return fix;
}

// ---------- percent signs ----------

/**
 * Percent signs: a straight slash rising to the right, half a letter tall or
 * more and under two, with a small mark (a dot or a little ring) above its
 * middle on the left and another below its middle on the right, both near it.
 * The marks must be the sign's own: neither touches other ink but the slash,
 * nothing is written right under the upper one (an i dot) or right over the
 * lower one (a ? or ! dot), and the slash runs through no letters. The reader
 * takes the author's % (a slash with a tiny ring at each end) for "7." or "/."
 * and 30% for "307.", a plausible wrong value. Returns each sign's strokes,
 * [upper mark, slash, lower mark].
 */
export function percentSigns<T extends Item>(items: T[], h: number): T[][] {
	const out: T[][] = [];
	const used = new Set<T>();
	// Everything on the pen paths: a table cell's strokes keep their own coordinates.
	const box = new Map(items.map((it) => [it, pathBox([it.s])]));
	const at = (it: T) => box.get(it)!;
	const mid = (it: T): [number, number] => [at(it).x + at(it).w / 2, at(it).y + at(it).h / 2];
	// Dots and small rings: round, not a short stroke (an i's stem).
	const small = items.filter((m) => {
		const q = at(m);
		return Math.max(q.w, q.h) < 0.5 * h && Math.max(q.w, q.h) <= 2.5 * Math.min(q.w, q.h) + 0.15 * h;
	});
	if (small.length < 2) return out;
	for (const s of items) {
		if (used.has(s) || !isStraight(s.s)) continue;
		const p = at(s);
		// Leaning well over (an f's or l's stem, a 1, stands nearly upright).
		if (p.h < 0.5 * h || p.h > 2 * h || p.w < 0.45 * p.h || p.w > 1.6 * p.h) continue;
		const pts = s.s.points, a = pts[0], z = pts[pts.length - 1];
		const [top, foot] = a[1] < z[1] ? [a, z] : [z, a];
		if (top[0] - foot[0] < 0.3 * p.w) continue; // rises to the right
		const [cx, cy] = mid(s), reach = 1.3 * Math.max(p.w, p.h);
		const others = items.filter((o) => o !== s);
		// Each mark stands apart from all ink but the slash.
		const own = (m: T) => others.every((o) => o === m || pathGap(o, m) > 0.08 * h);
		const near = (m: T) => m !== s && Math.hypot(mid(m)[0] - cx, mid(m)[1] - cy) <= reach;
		const upper = small.filter((m) => near(m) && mid(m)[0] < cx && mid(m)[1] < cy - 0.15 * p.h && mid(m)[1] <= p.y + 0.3 * p.h && own(m));
		const lower = small.filter((m) => near(m) && mid(m)[0] > cx && mid(m)[1] > cy + 0.15 * p.h && mid(m)[1] >= p.y + 0.6 * p.h && own(m));
		if (upper.length !== 1 || lower.length !== 1) continue;
		const [u, l] = [upper[0], lower[0]];
		// Ink right under the upper mark (an i's stem) or right over the lower one (an i's dot, or a ? or !), or
		// letters under the slash itself.
		const stroke = (o: T) => o !== u && o !== l && Math.max(at(o).w, at(o).h) >= 0.25 * h;
		const letter = (o: T) => o !== u && o !== l && Math.max(at(o).w, at(o).h) >= 0.4 * h;
		const inLine = (o: T, m: T) => at(o).x - 0.1 * h <= mid(m)[0] && mid(m)[0] <= at(o).x + at(o).w + 0.1 * h;
		if (others.some((o) => stroke(o) && inLine(o, u) && at(o).y > at(u).y && at(o).y - (at(u).y + at(u).h) < 1.2 * h)) continue;
		if (others.some((o) => o !== u && inLine(o, l) && at(o).y + at(o).h < at(l).y && at(l).y - (at(o).y + at(o).h) < 1.2 * h)) continue;
		if (others.some((o) => letter(o) && mid(o)[0] > p.x && mid(o)[0] < p.x + p.w && mid(o)[1] > p.y && mid(o)[1] < p.y + p.h)) continue;
		out.push([u, s, l]);
		used.add(u).add(s).add(l);
	}
	return out;
}

/**
 * Where the reading has a percent sign (see percentSigns) wrong: the
 * characters read over each sign ("7.", "/.", "1.", "%.") become one "%", and
 * where nothing was read over it the % goes after the character just before
 * it. A letter or digit read right after the sign starts a new word ("50%
 * confluent"). Returns what each changed character of `chars` becomes.
 */
export function percentFixes(chars: RecChar[], signs: Item[][], h: number): Map<number, string> {
	const fix = new Map<number, string>();
	for (const g of signs) {
		const slash = pathBox([g[1].s]);
		const x0 = Math.min(...g.map((i) => pathBox([i.s]).x)), x1 = Math.max(...g.map((i) => { const p = pathBox([i.s]); return p.x + p.w; }));
		// Over the sign: from the slash's left end (the mark beside it is no character of its own) to just past
		// the lower mark; a point or comma the reader made of the lower mark may sit a little further on (the
		// last frames of a reading run past the ink).
		const lo = Math.max(x0, slash.x + 0.2 * slash.w) - 0.1 * h;
		const hi = (c: RecChar) => x1 + (/[.,:;]/.test(c.c) ? 0.6 : 0.3) * h;
		const over: number[] = [];
		chars.forEach((c, i) => {
			if (!/\s/.test(c.c) && center(c) >= lo && center(c) <= hi(c)) over.push(i);
		});
		if (over.length && over.every((i) => chars[i].c === "%")) continue;
		const after = (k: number) => !!chars[k + 1] && /[\p{L}\p{N}]/u.test(chars[k + 1].c);
		if (over.length) {
			const last = over[over.length - 1];
			over.forEach((i, k) => fix.set(i, k ? "" : "%"));
			if (after(last)) fix.set(last, `${fix.get(last)} `);
			continue;
		}
		// Nothing read over it: after the last character before it, if that is a digit.
		let k = -1;
		chars.forEach((c, i) => {
			if (!/\s/.test(c.c) && center(c) < lo) k = i;
		});
		if (k >= 0 && /\d/.test(chars[k].c)) fix.set(k, `${chars[k].c}%${after(k) ? " " : ""}`);
	}
	return fix;
}

// ---------- exponents ----------

/**
 * Exponents written small and raised after a number (10⁶ written as a 1, a 0
 * and a small 6 up by the 0's top): runs of strokes, side by side with
 * nothing below them, whose bottom is above the middle of the characters
 * just before them and which are under 0.75 of their height, right after a
 * character read as a digit and not run into the next character. A minus
 * sign in front belongs to the exponent. Ticks (an apostrophe, a prime, quote
 * marks: only straight strokes) are no exponent, and neither is the top of a
 * ? or ! (its dot is under it). A degree sign is told apart by its reading
 * (layout.ts). Returns each exponent's strokes.
 */
export function exponents<T extends Item>(items: T[], chars: RecChar[], h: number): T[][] {
	const read = letters(chars);
	// Characters: strokes whose pen paths overlap or touch sideways, left to right (dots left out).
	const glyphRuns: { items: T[]; p: Box }[] = [];
	for (const it of [...items].filter((i) => !isDot(i, h)).sort((a, b) => pathBox([a.s]).x - pathBox([b.s]).x)) {
		const g = glyphRuns[glyphRuns.length - 1];
		const p = pathBox([it.s]);
		if (g && p.x <= g.p.x + g.p.w + 0.08 * h) {
			g.items.push(it);
			g.p = pathBox(g.items.map((i) => i.s));
		} else glyphRuns.push({ items: [it], p });
	}
	const out: T[][] = [];
	let base: Box | null = null, cur: T[] = [], signOnly = true;
	// A lone sign is no exponent.
	const close = () => {
		if (cur.length && !signOnly) out.push(cur);
		cur = [];
		signOnly = true;
	};
	glyphRuns.forEach((g, k) => {
		const { p } = g;
		const prev = glyphRuns[k - 1];
		if (!base || !prev || p.x - (prev.p.x + prev.p.w) > 0.8 * h) {
			close();
			base = p;
			return;
		}
		const tall = base.h;
		const raised = tall >= 0.5 * h && p.y + p.h <= base.y + 0.6 * tall && p.y <= base.y + 0.2 * tall && p.h <= 0.75 * tall;
		// A sign in front of the exponent: a flat dash, level with the exponent's middle.
		const sign = raised && p.h < 0.25 * tall && p.w > 2 * p.h && g.items.length === 1;
		const tick = g.items.every((i) => isStraight(i.s)) && !sign;
		// Nothing written under it (the top of a ? or ! has its dot below), and not run into a character
		// on the line right after it (a caret before a digit, the top of a letter split off).
		const over = items.some((o) => !g.items.includes(o) && o.b.x < p.x + p.w && right(o) > p.x && o.b.y > p.y + p.h);
		const next = glyphRuns[k + 1];
		const runIn = !!next && next.p.x - (p.x + p.w) < 0.45 * h && next.p.y + next.p.h > base.y + 0.6 * tall;
		if (raised && !tick && !over && !runIn && (sign || p.h >= 0.25 * tall)) {
			if (!cur.length) {
				// Right after a character read as a digit, over the character before it (not a piece of a letter split off).
				const before = read.filter((c) => center(c) < p.x).pop();
				const b0 = base.x - 0.3 * h, b1 = base.x + base.w + 0.3 * h;
				if (!before || !/\d/.test(before.c) || center(before) < b0 || center(before) > b1) {
					base = p;
					return;
				}
			}
			cur.push(...g.items);
			signOnly &&= sign;
			return;
		}
		close();
		base = p;
	});
	close();
	// Small pieces of the exponent's characters (the bar and foot of a small 4) go with it.
	const dots = items.filter((i) => isDot(i, h));
	return out.map((e) => {
		const p = pathBox(e.map((i) => i.s)), pad = 0.1 * h;
		return [...e, ...dots.filter((d) => d.b.x + d.b.w / 2 > p.x - pad && d.b.x + d.b.w / 2 < p.x + p.w + pad && d.b.y + d.b.h / 2 > p.y - pad && d.b.y + d.b.h / 2 < p.y + p.h + pad)];
	});
}

/**
 * Does an exponent start with a minus sign: a short flat dash left of its
 * digits? The reader reading the exponent alone may leave a dash that close to
 * a digit out.
 */
export function startsWithMinus(exp: Item[], h: number): boolean {
	const [first, ...rest] = [...exp].sort((a, b) => a.b.x - b.b.x);
	if (!rest.length) return false;
	const p = pathBox([first.s]);
	return p.h < 0.15 * h && p.w > 2 * p.h && p.w < 0.8 * h && rest.every((o) => o.b.x + o.b.w / 2 > p.x + p.w);
}

/** Left and right ends of a group of strokes. */
export function span(items: Item[]): [number, number] {
	return [Math.min(...items.map((i) => i.b.x)), Math.max(...items.map(right))];
}

/**
 * Ink the reader made no character of: groups of strokes (closer than half a
 * letter to each other) with no character read within about half a letter's
 * advance of any of them, at least `minSize` letters across or tall, and with
 * no character read inside their span. The model puts a character in the
 * frames over its letter, sometimes a little off to one side, so a stroke
 * counts as read when a character sits within half an advance of it.
 */
export function unreadInk<T extends Item>(items: T[], chars: RecChar[], h: number, minSize = 0.8): T[][] {
	const read = letters(chars);
	const pitch = Math.min(1.2 * h, Math.max(0.3 * h, charPitch(chars, 0.6 * h)));
	const tol = 0.5 * pitch;
	const near = (x0: number, x1: number) => read.some((c) => c.x1 >= x0 - tol && c.x0 <= x1 + tol);
	const loose = items.filter((it) => !near(it.b.x, right(it))).sort((a, b) => a.b.x - b.b.x);
	const groups: T[][] = [];
	for (const it of loose) {
		const g = groups[groups.length - 1];
		if (g && it.b.x - span(g)[1] < 0.5 * h) g.push(it);
		else groups.push([it]);
	}
	return groups.filter((g) => {
		const p = pathBox(g.map((i) => i.s));
		if (Math.max(p.w, p.h) < minSize * h) return false;
		const [x0, x1] = span(g);
		return !read.some((c) => center(c) > x0 && center(c) < x1);
	});
}

/** Does the group stand apart as a word: at least `gap` from every other stroke of the run, sideways? */
export function standsApart(g: Item[], run: Item[], gap: number): boolean {
	const [x0, x1] = span(g);
	return run.every((o) => g.includes(o) || o.b.x - x1 >= gap || x0 - right(o) >= gap);
}
