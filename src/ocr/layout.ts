/**
 * Turn ink into Markdown using the stroke geometry for structure and a
 * single-line text recognizer for the words:
 * - a page written on a slant is turned level first (deskew), and everything
 *   after works on the turned strokes, the reader's line images included
 * - tables and frames come next (tables.ts): a grid of drawn lines is read a
 *   row at a time; a box, frame or loop drawn around writing is dropped and the
 *   writing inside kept (a boxed note is its own paragraph, a circled word
 *   stays in its sentence)
 * - sketches become *[drawing]* (placeholders.ts)
 * - the rest is clustered into lines (lines.ts); a long line under a line
 *   (straight or wavy) makes it a heading, a title written much bigger than the
 *   text is one too, and elsewhere a long line is a rule
 * - list marks, numbering, nesting and paragraphs (structure.ts)
 * - a scribble or a struck-out word becomes [?] in its place, and each line's
 *   reading is checked against where the reader put its characters
 *   (coverage.ts): ink it made nothing of never vanishes, a value written over
 *   another reads as the new one, an exponent is read on its own (10^6), and a
 *   dropped decimal point is put back
 * Pure module (no DOM, no Obsidian) so it can be unit-tested.
 */
import { Box } from "../stroke";
import { Point, Stroke } from "../types";
import { Item, MIN_RULE, anySizeHeight, asRule, boxGap, centerIn, extent, isFlatLine, isStraight, item, median, midX, pageTilt, pathBox, right, rotateStrokes, samples, scaleStrokes, turnAbout, typicalHeight, verticalTurns } from "./ink";
import { drawnOver, droppedPoints, exponents, fixChars, hatching, isCoil, isScribbledOver, letterAsDigit, loneDigits, overwrites, percentFixes, percentSigns, selfCrossings, span, standsApart, startsWithMinus, unreadInk } from "./coverage";
import { TextLine, clusterLines, lineRuns, writingScale } from "./lines";
import { DRAWING, UNKNOWN, enclosed, findArrows, findRingGrid, findSketches, inWord, insideShare, isClosedLoop, isCrossOut, isZigzag, loopPolygon, struckBy } from "./placeholders";
import type { RecChar, RecResult } from "./recognizer";
import { Entry, LayoutHints, NUM_TEXT, assemble, leadingCluster, paragraphBreakPitch, parseLine, placeRules, takeMark } from "./structure";
import { CellReading, Table, cellsOfRow, findGrids, tableCells, tableMembers } from "./tables";

/** A reading's least sure word (0 when nothing was read). */
const leastConf = (r: RecResult) => (r.words.length ? Math.min(...r.words.map((w) => w.conf)) : 0);

export type { LayoutHints } from "./structure";
export { listDepths } from "./structure";

/** What the reader is told about a line it reads. */
export interface RecognizeOptions {
	/** The line is a table row or one cell of it: short, often a lone number, ID or call. */
	cell?: boolean;
	/** Skip the word correction: the question is whether the ink looks like letters at all. */
	raw?: boolean;
	/** Where a row line crosses from one cell into the next, as shares (0 to 1) of its ink width from the left (see CorrectOptions). */
	breaks?: number[];
}

/** Recognize the text in one line of strokes. */
export type Recognize = (strokes: Stroke[], opts?: RecognizeOptions) => Promise<RecResult>;

// ---------- reading a run of ink with placeholders ----------

/** Least confidence at which the reader's reading of a scribble-shaped stroke is taken as a word. */
const READABLE = 0.7;
/** Least mean confidence at which the new layer of a value written over is taken as read. */
const SURE = 0.85;
/** Least confidence of every letter for the line's own reading of a few letters to be taken as sure. */
const SURE_LETTER = 0.9;

/**
 * Is this the writing of someone who joins letters? The share of strokes
 * (dots, bars and dashes left out) that run over two letter heights wide: in
 * print every stroke is one letter, under that; in joined-up writing every
 * word of three letters or more is one such stroke.
 */
function joinedShare(items: Item[], hTyp: number): { share: number; n: number; wide: number } {
	let wide = 0, n = 0;
	for (const it of items) {
		const b = pathBox([it.s]);
		if (b.h < 0.4 * hTyp) continue;
		n++;
		if (b.w >= 2 * hTyp) wide++;
	}
	return { share: n ? wide / n : 0, n, wide };
}

/**
 * Is the page written joined-up? A page of print has no strokes that wide but
 * its scribbles: a handful at most, under a tenth of its strokes. A page of
 * joined-up writing has more, even when its capitals, digits and tables are printed.
 */
function pageIsJoinedUp(items: Item[], hTyp: number): boolean {
	const { share, wide } = joinedShare(items, hTyp);
	return wide >= 5 || share >= 0.12;
}

/** Does the writing around a candidate scribble join its letters? The line says so on its own when it has enough strokes. */
function isJoinedUp(context: Item[], c: Item, ctx: ReadCtx): boolean {
	if (ctx.pageJoined) return true;
	const line = joinedShare(context.filter((o) => o !== c), ctx.hTyp);
	return (line.n >= 4 && line.share >= 0.15) || (line.n >= 2 && line.share >= 0.34);
}

interface ReadCtx {
	recognize: Recognize;
	hTyp: number;
	/** Is the page written joined-up? */
	pageJoined: boolean;
	/** Passed to the reader with every line read here (table rows and cells say so). */
	opts?: RecognizeOptions;
	/** The order strokes were drawn in (a value written over another is drawn after it). */
	order?: Map<Stroke, number>;
}

/**
 * Scribbles in a run of ink. The one scribble rule: a stroke is a scribble
 * only if it is shaped like one (isZigzag: word wide, a letter band tall,
 * turning up and down six or more times), stands alone as a word (nothing else
 * written within half a letter of either end or inside its width: no i dot, no
 * t bar, no other part of a word), sits in printed writing (in joined-up
 * writing a word is shaped just like that, so the reader's guess is kept), and
 * the reader cannot read it with confidence; one that turns ten times or more
 * (a printed m or w turns four times) is a scribble even when the reader makes
 * a run of humps of it with confidence ("mum", "wwn"). Such a strong zigzag
 * written right after a word (closer than half a letter, "glycine" and its
 * scribble) counts as standing alone when it neither touches the word nor
 * loops (the rest of a joined-up word after a pen lift has its e's and a's),
 * and it then takes a sure reading to be kept as a word. `context` is the line
 * around the run (the whole row line for a table cell).
 */
async function findScribbles(items: Item[], ctx: ReadCtx, context: Item[]): Promise<Set<Item>> {
	const { hTyp } = ctx;
	const out = new Set<Item>();
	const candidates = items.filter((it) => isZigzag(it, hTyp));
	for (const c of candidates) {
		if (isJoinedUp(context, c, ctx)) continue;
		const turns = verticalTurns(c.s, 0.2 * hTyp);
		const others = items.filter((o) => o !== c && !candidates.includes(o)); // zigzags side by side scribble out one word
		if (others.some((o) => midX(o) > c.b.x && midX(o) < c.b.x + c.b.w)) continue;
		const near = others.filter((o) => o.b.y < c.b.y + c.b.h && o.b.y + o.b.h > c.b.y && boxGap(o.b, c.b) < 0.5 * hTyp);
		// A strong zigzag (no letter turns that often) may be written right after a word, as long as it does not
		// touch it and has no loops (the rest of a joined-up word after a pen lift has its e's and a's); written
		// that close, it takes a sure reading to be kept as a word run on from its neighbor.
		if (near.length && (turns < STRONG_TURNS || selfCrossings(c.s, 0.1 * hTyp) > 0 || near.some((o) => touches(o, c, 0.1 * hTyp)))) continue;
		const r = await ctx.recognize([c.s], ctx.opts);
		if (r.conf < (near.length ? SURE_WORD : READABLE) || (turns >= STRONG_TURNS && /^[mnuvwi]+$/i.test(r.text.trim()))) out.add(c);
	}
	return out;
}

/** A zigzag turning up and down this often is no letter or run of letters in print (a printed m or w turns four times). */
const STRONG_TURNS = 10;
/** Least confidence at which the reader's reading of such a zigzag in print is taken as a word. */
const SURE_WORD = 0.9;

/** Do two strokes' pen paths come within `d` of each other? */
function touches(a: Item, b: Item, d: number): boolean {
	if (boxGap(pathBox([a.s]), pathBox([b.s])) > d) return false;
	const q = samples([b.s], d);
	return samples([a.s], d).some(([x, y]) => q.some(([u, v]) => Math.hypot(x - u, y - v) <= d));
}

/** Left and right ends of a group of strokes' pen paths: in the coordinates the reader puts its characters in (a table cell's items keep boxes of their own). */
function penSpan(items: Item[]): [number, number] {
	const p = pathBox(items.map((i) => i.s));
	return [p.x, p.x + p.w];
}

/** Join pieces of a line, keeping punctuation written right after a placeholder attached to it ("[?],"), and an exponent to its number ("10^6"). */
function joinPieces(pieces: string[]): string {
	return pieces.filter(Boolean).reduce((out, t) => (out && !/^[,.;:!?)^]/.test(t) ? `${out} ${t}` : out + t), "");
}

/** Characters made with a crossbar: the bar is part of the letter. */
const BARRED = /[tfTFH+]/g;

/**
 * Is a bar taken for a strike-through (struckBy) the crossbar of a letter run
 * on over the rest of its word (a t bar over "the", one bar across the two t's
 * of "settle")? The struck strokes are read with the bar and without it. A
 * real strike through a word is read through it: without the line the word
 * reads the same or better. A crossbar belongs to a barred letter (t, f, T,
 * F, H, +) in the reading with it, and either the reading without it loses
 * that letter (the t reads as an l or a c) while the reading with it is at
 * least as sure (or the line's own reading of those letters is sure), or the
 * letters stay but read surer with the bar.
 */
async function isCrossbar(struck: Item[], line: Item[], ctx: ReadCtx): Promise<boolean> {
	const [bar, ...under] = struck;
	if (!under.length || !isStraight(bar.s)) return false;
	const opts = { ...ctx.opts, raw: true };
	const withBar = await ctx.recognize(struck.map((i) => i.s), opts);
	const without = await ctx.recognize(under.map((i) => i.s), opts);
	const barred = (t: string) => (t.match(BARRED) ?? []).length;
	if (!barred(withBar.text)) return false;
	// The t still reads as one without its bar: the bar must make the reading surer.
	if (barred(withBar.text) <= barred(without.text)) return withBar.conf >= without.conf + 0.02;
	if (withBar.conf >= without.conf) return true;
	const whole = await ctx.recognize(line.map((i) => i.s), opts);
	if (!whole.chars) return false;
	const [x0, x1] = span(struck);
	const inSpan = whole.chars.filter((c) => !/\s/.test(c.c) && (c.x0 + c.x1) / 2 > x0 && (c.x0 + c.x1) / 2 < x1);
	return inSpan.some((c) => barred(c.c) > 0) && Math.min(...inSpan.map((c) => c.p)) >= SURE_LETTER;
}

/**
 * Read a run of ink (a line, or a part of one in a table cell). A scribble or
 * struck-out word becomes [?] and the words on either side are read on their
 * own (the reader would otherwise turn the scribble into letters):
 * - a value written over another (coverage.ts overwrites) reads as the new
 *   value when that reads with confidence on its own, or a little less sure
 *   when the whole line reads the same there and the old value alone reads
 *   otherwise; else [?] (never the old value)
 * - a straight bar through a word (struckBy) strikes it out unless it is a
 *   letter's crossbar run on (isCrossbar)
 * - a stroke drawn back and forth over a word, an X, a zigzag, loops or
 *   hatching over its letters, a coil, or a zigzag scribble standing alone
 * The rest is read a run at a time and checked against where the reader put
 * its characters (readChecked).
 */
async function readInk(items: Item[], ctx: ReadCtx, spans: Item[][] = [], context: Item[] = items): Promise<string> {
	const sorted = [...items].sort((a, b) => midX(a) - midX(b));
	if (!sorted.length) return "";
	const { hTyp } = ctx;
	const fixed: { x0: number; x1: number; items: Set<Item>; text: string }[] = [];
	let whole: RecResult | null = null;
	if (ctx.order)
		for (const [old, layer] of overwrites(sorted, (it) => ctx.order?.get(it.s) ?? 0, hTyp)) {
			const [x0, x1] = span([...old, ...layer]);
			const r = await ctx.recognize(layer.map((i) => i.s), ctx.opts);
			const t = r.text.trim();
			let sure = r.conf >= SURE && leastConf(r) >= READABLE && /[\p{L}\p{N}]/u.test(t);
			if (!sure && /[\p{L}\p{N}]/u.test(t) && r.conf >= READABLE) {
				// Less sure on its own (a short value gives the reader little to go on): taken when the line's reading
				// says the same over the two layers and the old value alone reads otherwise (never the old value silently).
				whole ??= await ctx.recognize(sorted.map((i) => i.s), ctx.opts);
				const [p0, p1] = penSpan([...old, ...layer]);
				const over = (whole.chars ?? []).filter((c) => !/\s/.test(c.c) && (c.x0 + c.x1) / 2 >= p0 && (c.x0 + c.x1) / 2 <= p1).map((c) => c.c).join("");
				// Letters and digits only: the old strokes come without their decimal point.
				const marks = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "");
				if (over === t.replace(/\s+/g, "")) sure = marks((await ctx.recognize(old.map((i) => i.s), { ...ctx.opts, raw: true })).text) !== marks(over);
			}
			fixed.push({ x0, x1, items: new Set([...old, ...layer]), text: sure ? t : UNKNOWN });
		}
	const kept: Item[][] = [];
	for (const s of spans) if (!(await isCrossbar(s, sorted, ctx))) kept.push(s);
	spans = kept;
	const taken = (it: Item) => fixed.some((f) => f.items.has(it) || (midX(it) >= f.x0 && midX(it) <= f.x1)) || spans.some((s) => s.includes(it));
	const under = (x0: number, x1: number, not: Item[]) => sorted.filter((o) => !not.includes(o) && midX(o) > x0 && midX(o) < x1);
	// Hatching first, so a patch of it is taken whole.
	for (const g of hatching(sorted.filter((it) => !taken(it)), hTyp)) spans = [...spans, [...g, ...under(...span(g), g)]];
	for (const it of sorted)
		if (!taken(it) && (isCrossOut(it, hTyp) || drawnOver(it, sorted, hTyp) || isCoil(it, hTyp))) spans = [...spans, [it, ...under(it.b.x, right(it), [it])]];
	const scribbles = await findScribbles(sorted.filter((it) => !taken(it)), ctx, context);
	const holes = [
		...fixed,
		...spans.map((s) => ({ x0: Math.min(...s.map((i) => i.b.x)), x1: Math.max(...s.map(right)), items: new Set(s), text: UNKNOWN })),
		...[...scribbles].map((s) => ({ x0: s.b.x, x1: right(s), items: new Set([s]), text: UNKNOWN })),
	];
	const inHole = (it: Item) => holes.find((h) => h.items.has(it) || (midX(it) >= h.x0 && midX(it) <= h.x1));
	const parts: string[] = [];
	let run: Item[] = [];
	const readRun = async () => {
		if (run.length) parts.push(...(await readChecked(run, ctx, context)));
		run = [];
	};
	let last: (typeof holes)[number] | undefined;
	for (const it of sorted) {
		const hole = inHole(it);
		if (!hole) run.push(it);
		else if (run.length || (hole !== last && (hole.text !== UNKNOWN || parts[parts.length - 1] !== UNKNOWN))) {
			// Scribbles with no word between them scribble out one word.
			await readRun();
			parts.push(hole.text);
			last = hole;
		}
	}
	await readRun();
	return joinPieces(parts);
}

/**
 * Read a run of ink and check the reading against the ink, by where the
 * reader put each character (coverage.ts):
 * - an exponent written small and raised after a number is read on its own
 *   and written ^6, or ^[?] when its readings do not agree on digits
 *   (exponentText)
 * - ink the reader made no character of must not vanish (judgeUnread)
 * - a decimal point the reader dropped between two digits is put back, a
 *   percent sign is "%" whatever the reader made of it, and a lone 9 or 4
 *   read as the letter a is that digit (checkChars)
 * Around what was found, the run is read again a piece at a time.
 */
async function readChecked(run: Item[], ctx: ReadCtx, context: Item[], depth = 0): Promise<string[]> {
	const r = await ctx.recognize(run.map((i) => i.s), ctx.opts);
	const text = r.text.trim();
	// A reader that gives no character positions is taken as read.
	if (!r.chars) return [text];
	const { hTyp } = ctx;
	// A run already read in pieces twice is taken as read, its characters checked against the ink.
	if (depth >= 2) return [checkChars(text, r.chars, run, hTyp)];
	const found: { g: Item[]; text: string }[] = [];
	if (!depth)
		for (const e of exponents(run, r.chars, hTyp)) {
			const er = await ctx.recognize(e.map((i) => i.s), { ...ctx.opts, raw: true });
			// A small ring up there is a degree sign (37°C), left to the line's reading.
			if (e.length === 1 && /^[°oO0]$/.test(er.text.trim())) continue;
			// Small digits blot under a pen of the usual width (an 8 fills in to a 6): read them again with a thinner one.
			const thin = await ctx.recognize(e.map((i) => ({ ...i.s, size: THIN_PEN * i.s.size })), { ...ctx.opts, raw: true });
			let t = exponentText([er, thin], r.chars, e, hTyp);
			if (/^\d/.test(t) && startsWithMinus(e, hTyp)) t = `-${t}`;
			found.push({ g: e, text: `^${/^[-+]?\d{1,3}$/.test(t) ? t : UNKNOWN}` });
		}
	const signs = percentSigns(run, hTyp).flat();
	for (const g of unreadInk(run, r.chars, hTyp)) {
		if (g.some((it) => signs.includes(it) || found.some((f) => f.g.includes(it)))) continue;
		const t = await judgeUnread(g, run, /\S/.test(text), ctx, !isJoinedUp(context, run[0], ctx));
		if (t !== null) found.push({ g, text: t });
	}
	if (!found.length) return [checkChars(text, r.chars, run, hTyp)];
	const groupOf = (it: Item) => found.find(({ g }) => g.includes(it) || (midX(it) > span(g)[0] && midX(it) < span(g)[1]));
	const out: string[] = [];
	let rest: Item[] = [];
	const flush = async () => {
		if (rest.length) out.push(...(await readChecked(rest, ctx, context, depth + 1)));
		rest = [];
	};
	let last: (typeof found)[number] | undefined;
	for (const it of [...run].sort((a, b) => a.b.x - b.b.x)) {
		const f = groupOf(it);
		if (!f) rest.push(it);
		else if (f !== last) {
			await flush();
			out.push(f.text);
			last = f;
		}
	}
	await flush();
	return out;
}

/** An exponent is read again alone with its pen this much thinner. */
const THIN_PEN = 0.6;
/** A reading of an exponent's digits stands against the other lone reading saying nothing when this sure, and wins over one saying other digits when this sure while that one is under DOUBTFUL. */
const EXPONENT_SURE = 0.7, EXPONENT_CLEAR = 0.9, DOUBTFUL = 0.7;
/** The line's digits over an exponent stand alone (both lone readings read letters) when read at least this sure. */
const LINE_DIGITS = 0.5;

/**
 * An exponent's digits, from its two readings on its own (`alone`: at its own
 * pen and a thinner one) and the line reading's characters over it. A wrong
 * power of ten is worse than [?], so:
 * - the two lone readings agree on digits: those
 * - they disagree: the one the line's characters agree with, or one that is
 *   clearly sure while the other is not; else [?] (an 8 blotted to a 6)
 * - only one reads digits and the other nothing: those, when sure
 * - neither reads digits: the line's digits, or a letter read for a digit (S
 *   for 5) where the line reads the same; else [?] (10^6 whose small 6 read
 *   alone as "s" is not 10^5)
 * A minus sign any reading saw counts (the caller also looks for one in the ink).
 */
function exponentText(alone: RecResult[], chars: RecChar[], e: Item[], h: number): string {
	const clean = (t: string) => t.replace(/\s+/g, "").replace("−", "-");
	const asDigits = (t: string) => [...t].map((c) => DIGIT_LOOKALIKE[c] ?? c).join("");
	const digits = (t: string) => /^-?\d{1,3}$/.test(t);
	const bare = (t: string) => t.replace(/^-/, "");
	const [x0, x1] = penSpan(e);
	const over = chars.filter((c) => !/\s/.test(c.c) && (c.x0 + c.x1) / 2 >= x0 - 0.2 * h && (c.x0 + c.x1) / 2 <= x1 + 0.2 * h);
	const line = clean(over.map((c) => c.c).join(""));
	const reads = alone.map((r) => ({ t: clean(r.text), conf: r.conf }));
	const signed = (t: string) => (/^-/.test(line) || reads.some((r) => /^-/.test(r.t)) ? `-${bare(t)}` : bare(t));
	const [a, b] = reads;
	if (digits(a.t) && digits(b.t)) {
		if (bare(a.t) === bare(b.t)) return signed(a.t);
		const pick = digits(line) ? reads.find((r) => bare(r.t) === bare(line)) : reads.find((r, i) => r.conf >= EXPONENT_CLEAR && reads[1 - i].conf < DOUBTFUL);
		return pick ? signed(pick.t) : UNKNOWN;
	}
	const one = reads.find((r) => digits(r.t));
	if (one) {
		const other = reads.find((r) => r !== one)!;
		// The other reading says nothing, or reads letters that stand for these digits.
		const fits = !other.t || asDigits(other.t) === one.t || (digits(line) && bare(line) === bare(one.t));
		return fits && (one.conf >= EXPONENT_SURE || (digits(line) && bare(line) === bare(one.t))) ? signed(one.t) : UNKNOWN;
	}
	// The line read digits there and neither lone reading did: the line's, when it read them with some confidence.
	if (digits(line)) return reads.every((r) => !r.t || asDigits(r.t) === bare(line)) || Math.min(...over.map((c) => c.p)) >= LINE_DIGITS ? line : UNKNOWN;
	// Letters read for digits: only where the line reads the same.
	return line && digits(asDigits(a.t)) && asDigits(line) === asDigits(a.t) ? asDigits(a.t) : UNKNOWN;
}

/**
 * A reading's characters checked against the ink they were read over: a
 * decimal point the reader dropped between two digits is put back, a percent
 * sign it read as "7." or "/." (30% as "307.") is "%" again, and a one-letter
 * word read as a small round letter that stands as tall as a digit (the
 * author's 9 read as "a") is that digit (coverage.ts).
 */
function checkChars(text: string, chars: RecChar[], run: Item[], h: number): string {
	const fix = new Map<number, string>(droppedPoints(chars, run, h).map((i) => [i, `${chars[i].c}.`]));
	for (const [i, t] of [...percentFixes(chars, percentSigns(run, h), h), ...loneDigits(chars, run, h)]) fix.set(i, t);
	return fix.size ? fixChars(text, chars, (i) => fix.get(i)) : text;
}

/**
 * What a group of strokes the reader made no character of stands for (null:
 * leave it to the line reading):
 * - scribbled over (an X, hatching, loops or a zigzag over letters, a coil): [?]
 * - a word standing apart (half a letter from the rest of the run) that the
 *   line reading dropped: what it reads as on its own when that is sure; in
 *   printed writing [?] when it is a word wide and reads as nothing sure, in
 *   joined-up writing what it reads as anyway (a scribble there may come out
 *   as letters, so that no real word is lost)
 * - a mark (under half a letter wide like a 1 or a bracket, flat like a dash
 *   or a wave, or drawn along a level straight line like an arrow): what it
 *   reads as on its own, or nothing; never [?]
 * - a piece of a word, or ink in a run that reads as nothing at all (an empty
 *   table cell is read again from its row): left to the line reading
 */
async function judgeUnread(g: Item[], run: Item[], readSome: boolean, ctx: ReadCtx, print: boolean): Promise<string | null> {
	const { hTyp } = ctx;
	const p = pathBox(g.map((i) => i.s));
	const mark =
		p.h < 0.5 * hTyp ||
		p.w < 0.5 * hTyp ||
		(g.length === 1 && p.w >= 3 * p.h) ||
		g.some((i) => {
			const q = pathBox([i.s]);
			return isStraight(i.s) && q.h <= 0.3 * hTyp && q.w >= 0.6 * p.w;
		});
	const apart = standsApart(g, run, 0.5 * hTyp);
	if (!mark && (apart || p.w >= 1.2 * hTyp) && isScribbledOver(g, hTyp, print)) return UNKNOWN;
	if (!apart || !readSome) return null;
	const alone = await ctx.recognize(g.map((i) => i.s), ctx.opts);
	const t = alone.text.trim();
	if ((alone.conf >= READABLE && /[\p{L}\p{N}]/u.test(t)) || ((mark || !print) && t)) return t;
	return mark || p.w < hTyp ? "" : UNKNOWN;
}

// ---------- tables ----------

/** Letters a handwriting recognizer commonly reads for digits. */
const DIGIT_LOOKALIKE: Record<string, string> = { O: "0", o: "0", Q: "0", I: "1", l: "1", i: "1", Z: "2", z: "2", A: "4", S: "5", s: "5", b: "6", G: "6", T: "7", B: "8", a: "9", q: "9", g: "9" };
/** A plain number, ratio or percentage: 23.4, 0.06, 1:10, -20, 52%. */
const NUMBER = /^[<>~±+-]?\d+([.,:/]\d+)*%?$/;

/**
 * In a column of numbers, a body cell that reads as letters and digits mixed
 * ("sa.0", "a") is almost always a misread number: swap look-alike letters for
 * digits, but only when that turns the cell into a clean number (so "ND",
 * "neg" or "12 h" are left alone). A column counts as numbers when at least
 * two thirds of its filled body cells (and at least two) already read as clean numbers.
 */
function fixNumberColumns(text: string[][]): void {
	for (let c = 0; c < text[0].length; c++) {
		const body = text.slice(1).map((r) => r[c]).filter((t) => t && t !== "-" && t !== UNKNOWN);
		const numbers = body.filter((t) => NUMBER.test(t)).length;
		if (numbers < 2 || numbers < (2 / 3) * body.length) continue;
		for (const row of text.slice(1)) {
			const fixed = [...row[c]].map((ch) => DIGIT_LOOKALIKE[ch] ?? ch).join("");
			if (!NUMBER.test(row[c]) && NUMBER.test(fixed)) row[c] = fixed;
		}
	}
}

const sortedX = (items: Item[]) => [...items].sort((a, b) => midX(a) - midX(b));

/** Words or calls, no digits: "pos", "R", "no growth". */
const WORDS = /^\p{L}[\p{L} ]*$/u;
/** Sample, well and patient IDs: letters then digits ("S14", "D2", "KZN-11"). */
const IDS = /^\p{L}{1,4}-?\d{1,5}$/u;

/**
 * A column holds one kind of value: numbers, words and calls, or IDs. A body
 * cell whose reading breaks its column's kind (a call read as a digit right
 * after a number, "R" as 2; an ID read as letters, "S14" as sia) is read again
 * on its own, and that reading is kept when it fits the column. A column has a
 * kind when two thirds of its filled body cells, and at least three, share it.
 */
async function fitColumns(text: string[][], cells: Item[][][], ctx: ReadCtx): Promise<void> {
	for (let c = 0; c < text[0].length; c++) {
		const body = text.slice(1).map((r) => r[c]).filter((t) => t && t !== "-" && !t.includes(UNKNOWN));
		for (const kind of [NUMBER, WORDS, IDS]) {
			const n = body.filter((t) => kind.test(t)).length;
			if (n < 3 || n < (2 / 3) * body.length) continue;
			for (let r = 1; r < text.length; r++) {
				const t = text[r][c], items = cells[r][c];
				if (!t || t === "-" || t.includes(UNKNOWN) || kind.test(t) || clusterLines(items, ctx.hTyp).length !== 1) continue;
				const alone = (await ctx.recognize(sortedX(items).map((i) => i.s), ctx.opts)).text.trim();
				if (kind.test(alone)) text[r][c] = alone;
			}
		}
	}
}

/** Letter or digit: a cell reading without one says nothing about a cell with letter-sized ink. */
const ALNUM = /[\p{L}\p{N}]/u;
/** A row reading of a word the reader ran across two cells, less sure than this, is checked against the cell read on its own. */
const SPLIT_SURE = 0.75;
/** A number in a row reading less sure than this is checked against the cell read on its own, which must be surer by NUMBER_MARGIN to win. */
const NUMBER_SURE = 0.7;
const NUMBER_MARGIN = 0.2;

/** Characters of a reading that stand for a letter-sized mark (points, commas and the like left out). */
const marksIn = (t: string) => [...t].filter((ch) => !/[\s.,:;'`·]/.test(ch)).length;

/**
 * Letters written apart in a cell that no other cell's characters lie on:
 * strokes overlapping side to side are one letter, and the last letter of a
 * neighbor's word that ran over the column line is the neighbor's. -1 when a
 * stroke runs over several letters (joined-up writing: letters cannot be counted).
 */
function lettersApart(items: Item[], others: number[], hTyp: number): number {
	const boxes = items.map((i) => pathBox([i.s])).filter((b) => Math.max(b.w, b.h) >= 0.4 * hTyp).sort((a, b) => a.x - b.x);
	const letters: [number, number][] = [];
	for (const b of boxes) {
		if (b.w > 1.5 * hTyp) return -1;
		const last = letters[letters.length - 1];
		if (last && b.x <= last[1]) last[1] = Math.max(last[1], b.x + b.w);
		else letters.push([b.x, b.x + b.w]);
	}
	const pad = 0.25 * hTyp;
	return letters.filter(([a, b]) => !others.some((x) => x > a - pad && x < b + pad)).length;
}

/**
 * A number read without its decimal point although the cell holds one dot at
 * the foot of its digits, in the gap between two of them (a dot touching any
 * other stroke side to side is a piece of a digit): in small writing the
 * reader can miss a point ("2250" for 22.50), a value off by 100 that still
 * looks right. `xs` are where the digits were read.
 */
export function restorePoint(text: string, xs: number[], items: Item[], hTyp: number): string {
	if (!/^\d{2,}$/.test(text) || xs.length !== text.length) return text;
	const boxes = items.map((i) => pathBox([i.s]));
	const foot = median(boxes.filter((b) => b.h >= 0.4 * hTyp).map((b) => b.y + b.h), NaN);
	const apart = (d: Box) => boxes.every((b) => b === d || b.x > d.x + d.w || b.x + b.w < d.x);
	const dots = boxes.filter((b) => Math.max(b.w, b.h) < 0.2 * hTyp && Math.abs(b.y + b.h / 2 - foot) < 0.3 * hTyp && apart(b));
	if (dots.length !== 1) return text;
	const x = dots[0].x + dots[0].w / 2;
	const k = xs.filter((v) => v < x).length;
	return k > 0 && k < text.length ? `${text.slice(0, k)}.${text.slice(k)}` : text;
}

/**
 * A cell's reading checked against its ink like a line's (checkChars): a
 * percent sign read as "7." or "/." is "%" again, and a cell read as one small
 * round letter that stands as tall as the row's digits is that digit (a 9
 * read as "a"). `xs` are where its characters were read, `row` the strokes of
 * its row line and `read` that line's characters, which tell the row's small
 * letters from its capitals and digits.
 */
function checkCell(text: string, xs: number[], items: Item[], row: Item[], read: RecChar[], h: number): string {
	const marks = [...text].filter((c) => !/\s/.test(c));
	if (marks.length === 1 && /^[aogq]$/.test(text)) return letterAsDigit(text, items, row.filter((it) => !items.includes(it)), read, h) ?? text;
	const signs = percentSigns(items, h);
	if (!signs.length || marks.length !== xs.length) return text;
	// The cell's characters where they were read, spaces between words.
	const chars: RecChar[] = [];
	let k = 0;
	for (const c of text) chars.push(/\s/.test(c) ? { c, p: 1, x0: xs[k - 1] ?? xs[0], x1: xs[k] ?? xs[k - 1] } : { c, p: 1, x0: xs[k], x1: xs[k++] });
	const fix = percentFixes(chars, signs, h);
	return fix.size ? fixChars(text, chars, (i) => fix.get(i)) : text;
}

/**
 * Read a table row a text line at a time: each line once across all its
 * cells, then hand the characters back to the cells by where the reader put
 * them (cellsOfRow). A short cell ("1", "D4", "0.5") read on its own gives the
 * model almost no context and is often misread; with the rest of the row
 * beside it, it is read like ordinary text, and one read per line instead of
 * one per cell keeps a big table quick. The reader is told where the cells
 * meet (`breaks`), so it never reads a number in one cell and a unit in the
 * next as one value, nor joins words across cells, and keeps header capitals.
 *
 * A cell holding only a short flat stroke is a dash ("no value") whatever the
 * reader made of it. A cell is read on its own when it may hold a scribble or
 * a cross-out (it can become [?]), when the row reading gave it nothing, and
 * to check the row reading where it is likely wrong: it has fewer characters
 * than the cell has letters written apart (the reader dropped one: "3.8" for
 * 31.8), it is an unsure piece of a word the reader ran across cells, or an
 * unsure number (the surer reading wins: small writing can lose a digit or a
 * decimal point in either).
 */
async function readRow(row: Item[][], ctx: ReadCtx): Promise<string[]> {
	const { hTyp } = ctx;
	const cellOf = new Map<Item, number>();
	row.forEach((cell, c) => cell.forEach((it) => cellOf.set(it, c)));
	const parts: string[][] = row.map(() => []);
	const letterSized = (items: Item[]) => items.some((i) => Math.max(i.b.w, i.b.h) >= 0.5 * hTyp);
	for (const line of clusterLines(row.flat(), hTyp)) {
		const pieces = row.map((_, c) => sortedX(line.items.filter((it) => cellOf.get(it) === c)));
		const filled = pieces.map((p, c) => (p.length ? c : -1)).filter((c) => c >= 0);
		const mayBePlaceholder = (it: Item) => isCrossOut(it, hTyp) || (isZigzag(it, hTyp) && !isJoinedUp(line.items, it, ctx));
		const dash = new Set(filled.filter((c) => isDash(pieces[c], hTyp)));
		const own = new Set(filled.filter((c) => !dash.has(c) && pieces[c].some(mayBePlaceholder)));
		const got = new Map<number, CellReading | null>();
		let rowChars: RecChar[] = [];
		if (filled.some((c) => !dash.has(c) && !own.has(c))) {
			// The whole line is read, dashes and all: the reader reads a row with a gap in it worse.
			const ink = filled.map((c) => pieces[c].map((i): [number, number] => [i.b.x, i.b.x + i.b.w]));
			const left = Math.min(...ink.flat().map((s) => s[0])), right = Math.max(...ink.flat().map((s) => s[1]));
			// Where one cell's ink ends and the next one's starts, as a share of the line's ink width.
			const breaks = ink.slice(1).map((spans, k) => {
				const a = Math.max(...ink[k].map((s) => s[1])), b = Math.min(...spans.map((s) => s[0]));
				return ((a + b) / 2 - left) / Math.max(1, right - left);
			});
			const r = await ctx.recognize(filled.flatMap((c) => pieces[c].map((i) => i.s)), { ...ctx.opts, breaks });
			rowChars = r.chars ?? [];
			cellsOfRow(r, ink, hTyp).forEach((g, k) => got.set(filled[k], g));
		}
		const readAlone = async (c: number): Promise<CellReading> => {
			const r = await ctx.recognize(pieces[c].map((i) => i.s), ctx.opts);
			const chars = (r.chars ?? []).filter((ch) => !/\s/.test(ch.c));
			return { text: r.text.trim(), conf: r.words.length ? Math.min(...r.words.map((w) => w.conf)) : 0, xs: chars.map((ch) => (ch.x0 + ch.x1) / 2), split: false };
		};
		const settle = async (c: number): Promise<string> => {
			const g = got.get(c);
			let best = g && g.text && (ALNUM.test(g.text) || !letterSized(pieces[c])) ? g : await readAlone(c);
			if (best === g) {
				const n = lettersApart(pieces[c], filled.flatMap((o) => (o === c ? [] : got.get(o)?.xs ?? [])), hTyp);
				const dropped = n > marksIn(g.text);
				const unsureSplit = g.split && g.conf < SPLIT_SURE;
				const unsureNumber = NUMBER.test(g.text) && g.conf < NUMBER_SURE;
				if (dropped || unsureSplit || unsureNumber) {
					const a = await readAlone(c);
					// The reading that accounts for more of the letters written, if about as sure.
					const more = marksIn(a.text) > marksIn(g.text) && marksIn(a.text) <= n && a.conf >= 0.75 * g.conf;
					if ((dropped && more) || (unsureSplit && a.text && a.conf > g.conf) || (unsureNumber && NUMBER.test(a.text) && a.conf > g.conf + NUMBER_MARGIN)) best = a;
				}
			}
			return checkCell(restorePoint(best.text, best.xs, pieces[c], hTyp), best.xs, pieces[c], line.items, rowChars, hTyp);
		};
		for (const c of filled) {
			let text = dash.has(c) ? "-" : own.has(c) ? await readInk(pieces[c], ctx, [], line.items) : await settle(c);
			// Writing the reader finds nothing in is still marked.
			if (!text && letterSized(pieces[c])) text = UNKNOWN;
			if (text) parts[c].push(text);
		}
	}
	return parts.map((p) => p.join(" ").replace(/\s+/g, " ").trim());
}

/**
 * One or two flat strokes, much wider than tall and under a letter high: a
 * written dash. Measured on the pen path: the pen's width does not shrink with
 * small writing, so the inked box of a small dash is nearly as tall as wide.
 */
function isDash(items: Item[], hTyp: number): boolean {
	return (
		items.length > 0 &&
		items.length <= 2 &&
		items.every((i) => {
			const p = pathBox([i.s]);
			return p.h < 0.35 * hTyp && p.w >= 0.3 * hTyp && p.w > 2 * p.h && p.w < 2.5 * hTyp;
		})
	);
}

async function tableToMarkdown(cells: Item[][][], ctx: ReadCtx): Promise<string> {
	const text: string[][] = [];
	for (const row of cells) text.push(await readRow(row, ctx));
	await fitColumns(text, cells, ctx);
	fixNumberColumns(text);
	const line = (r: string[]) => `| ${r.map((s) => s.replace(/\|/g, "\\|").trim()).join(" | ")} |`;
	return [line(text[0]), `|${" --- |".repeat(text[0].length)}`, ...text.slice(1).map(line)].join("\n");
}

// ---------- page regions ----------

interface Regions {
	tables: { t: Table; cells: Item[][][] }[];
	sketches: Item[][];
	/** Strokes left for text lines, rules and marks. */
	free: Item[];
	/** Group id of strokes inside a box, frame or loop that holds writing. */
	groupOf: Map<Item, number>;
	hTable: number;
}

/** Two letters in a row: a word, not digits or marks. */
const LETTERS = /\p{L}{2,}/u;

/**
 * Is what a box, frame or loop goes around a sketch rather than writing?
 * Writing is the usual case (a boxed note, a circled word, joined-up or not),
 * so it takes clear signs of a sketch: nothing inside, a grid of wells, a
 * stroke far bigger than a letter, or ink the reader finds no word in. A word
 * is two letters or digits in a row, with two exceptions:
 * - an outline the size of a sketch (three letters across) that is not drawn
 *   tight around one line needs two letters, and short straight marks are no
 *   word: colonies in a dish or rods in a microscope field read as digits
 *   ("080", "11x"), never as words; a circled number is drawn tight around it
 * - a loop drawn tight around one character in a sentence (a circled R, 5 or
 *   +) holds that character; `inSentence` says there is writing just before it
 */
async function holdsSketch(inside: Item[], box: Box, poly: [number, number][] | null, h: number, recognize: Recognize, inSentence: boolean): Promise<boolean> {
	if (!inside.length || findRingGrid(inside, h).length) return true;
	if (inside.some((it) => Math.max(it.b.w, it.b.h) >= 4 * h && it.b.h >= 2.5 * h)) return true;
	// Circles standing apart (wells, colonies, nodes), unlike the o's of words, which touch their letters.
	const rings = inside.filter((it) => isClosedLoop(it, 0.8 * h) && inside.every((o) => o === it || boxGap(o.b, it.b) >= 0.5 * h));
	if (rings.length >= 2) return true;
	const lines = clusterLines(inside, h);
	const tight = lines.length === 1 && box.h <= 3 * Math.max(h, lines[0].bottom - lines[0].top);
	// A circled character is letter sized and lies inside its loop (touching it at most); a Q's
	// tail runs out through its bowl, and a stray piece of a letter is far smaller.
	const ink = pathBox(inside.map((i) => i.s));
	const circled = tight && inSentence && inside.length <= 3 && Math.max(ink.w, ink.h) >= 0.6 * h && inside.every((it) => insideShare(it.s, box, poly) >= 0.9);
	// A circled minus sign is one flat stroke, which the reader alone sees nothing in.
	if (circled && inside.length === 1 && isStraight(inside[0].s) && ink.h < 0.25 * ink.w) return false;
	const word = circled ? /[\p{L}\p{N}+?]/u : !tight && Math.max(box.w, box.h) >= 3 * h ? LETTERS : /[\p{L}\p{N}]{2,}/u;
	// In a sketch-sized outline, short straight marks (rods in a microscope field, hatching) are no
	// word, whatever the reader makes of them; writing is mostly curves.
	const marks = (its: Item[]) => its.filter((i) => isStraight(i.s)).length >= 0.8 * its.length;
	if (word === LETTERS && inside.length >= 5 && marks(inside)) return true;
	for (const l of lines) {
		if (word === LETTERS && l.items.length >= 3 && marks(l.items)) continue;
		// The raw reading: the word correction would turn marks like colonies ("00") into a term ("OD").
		if (word.test((await recognize(l.items.map((i) => i.s), { raw: true })).text)) return false;
	}
	return true;
}

/**
 * Split the page into tables, sketches and free strokes. Tables come first
 * (their lines and cell writing are taken out), then boxes, frames and loops
 * around writing (the outline is dropped, the writing kept), then sketches.
 */
async function findRegions(strokes: Stroke[], recognize: Recognize): Promise<Regions> {
	const all = strokes.map(item);
	// Letter height from strokes that are not long straight lines (table lines would inflate it).
	const hTable = typicalHeight(all.filter((i) => !asRule(i.s)));
	const grids = findGrids(strokes, hTable);
	const claimed = new Set<Stroke>();
	const tables: Regions["tables"] = [];
	for (const t of grids.tables) {
		// Straight lines that are not this table's (a border that missed it) are never cell writing.
		const members = tableMembers(t, all.filter((it) => !claimed.has(it.s) && !grids.lineStrokes.has(it.s)), hTable);
		const cells = tableCells(t, members, hTable);
		if (!cells) continue;
		tables.push({ t, cells });
		for (const s of t.rules) claimed.add(s);
		for (const m of members) claimed.add(m.s);
		for (const s of grids.lineStrokes) if (!claimed.has(s) && centerIn(item(s), t.box)) claimed.add(s);
	}
	let rest = all.filter((it) => !claimed.has(it.s));
	const h = typicalHeight(rest.filter((i) => !asRule(i.s)));

	// Boxes, frames and loops around writing.
	const groupOf = new Map<Item, number>();
	const dropped = new Set<Item>();
	const seeds: Item[][] = [];
	const outlines: { outline: Item[]; box: { x: number; y: number; w: number; h: number }; poly: [number, number][] | null }[] = [];
	for (const f of grids.frames) {
		const outline = rest.filter((it) => f.rules.has(it.s));
		if (outline.length === f.rules.size) outlines.push({ outline, box: f.box, poly: null });
	}
	// A loop around a word is taller than the letters in it; a check box or a letter o is not.
	for (const it of rest) if (!outlines.some((o) => o.outline.includes(it)) && isClosedLoop(it, 1.2 * h)) outlines.push({ outline: [it], box: pathBox([it.s]), poly: loopPolygon(it.s) });
	// Biggest first, so a loop around a word inside a boxed note is still found.
	outlines.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h);
	let group = 0;
	for (const o of outlines) {
		if (o.outline.some((it) => dropped.has(it) || groupOf.has(it))) continue;
		const inside = enclosed(o.box, o.poly, rest.filter((it) => !o.outline.includes(it) && !dropped.has(it)));
		if (!inside.length && o.outline.length === 1) continue; // an empty loop: a shape, left to the sketch finder
		// Writing just before it on the same line: the loop is inside a sentence (a check box starts its line).
		const mid = o.box.y + o.box.h / 2;
		const inSentence = rest.some((it) => !inside.includes(it) && !o.outline.includes(it) && Math.max(it.b.w, it.b.h) >= 0.5 * h && right(it) <= o.box.x + 0.25 * h && o.box.x - right(it) < 3 * h && Math.abs(it.midY - mid) < 0.6 * o.box.h);
		if (await holdsSketch(inside, o.box, o.poly, h, recognize, inSentence)) {
			// Only an outline the size of a sketch starts one; a small one is left as it is, and so is
			// the round capital of a big title (an O or Q with a piece of its tail inside).
			const letter = o.outline.length === 1 && o.box.h < 4 * h && inWord(o.outline[0], rest);
			if (Math.max(o.box.w, o.box.h) >= 3 * h && !letter) seeds.push([...o.outline, ...inside.filter((it) => !groupOf.has(it))]);
			continue;
		}
		o.outline.forEach((it) => dropped.add(it));
		// A loop around part of a line (a circled word) leaves the word in its sentence.
		const [top, bot] = [Math.min(...inside.map((i) => i.b.y)), Math.max(...inside.map((i) => i.b.y + i.b.h))];
		const inline = rest.some((it) => !inside.includes(it) && !o.outline.includes(it) && it.midY > top && it.midY < bot && Math.min(Math.abs(it.b.x - o.box.x - o.box.w), Math.abs(o.box.x - it.b.x - it.b.w)) < 3 * h);
		if (!inline) {
			group++;
			for (const it of inside) if (!groupOf.has(it)) groupOf.set(it, group);
		}
	}
	rest = rest.filter((it) => !dropped.has(it));
	const writing = new Set(groupOf.keys());
	const loose = rest.filter((it) => !writing.has(it));
	// An arrow drawn from one note to another is a mark, dropped like a star in the margin, unless it is part of a sketch.
	const arrows = findArrows(loose, h);
	const sketches = findSketches(loose, h, seeds.map((g) => g.filter((it) => rest.includes(it))), arrows);
	const sketched = new Set(sketches.flat());
	const marks = new Set(arrows.filter((a) => !a.some((it) => sketched.has(it))).flat());
	return { tables, sketches, free: rest.filter((it) => !sketched.has(it) && !marks.has(it)), groupOf, hTable };
}

// ---------- lines ----------

/** Median height of a line's letter strokes, leaving out pieces under 0.4 of its tallest (dots, bars, joins). */
function strokeSize(l: TextLine): number {
	const tallest = Math.max(...l.items.map((i) => i.b.h));
	return median(l.items.map((i) => i.b.h).filter((v) => v >= 0.4 * tallest), 0);
}

/**
 * Height of a line's tallest letters: the median height of its strokes' pen
 * paths at least 0.75 of its tallest (capitals, digits, ascenders and tails; a
 * joined-up word's whole stroke). The same in a line of capitals and digits as
 * in a line of small letters with a few tall ones, so only bigger writing
 * measures bigger. On the pen path, as the pen's width does not grow with the
 * letters.
 */
function tallSize(l: TextLine): number {
	const hs = l.items.map((i) => pathBox([i.s]).h);
	const tallest = Math.max(...hs);
	return median(hs.filter((v) => v >= 0.75 * tallest), 0);
}

/** A word that is a number, an ID or a call ("24", "D2", "S1", "R", "NEG", "0.5"): no title is made of these. */
const VALUE_WORD = /^(?:[<>~±+-]?\d[\d.,:/%]*|\p{L}{1,3}-?\d[\d.]*|[RSI]|pos|neg|POS|NEG|ND|NTC|NA)[.,;:]?$/u;

/**
 * A line written much bigger than the page's text (a title on a free page,
 * underlined or not, at 1.4 times the text or more) is a heading. Big means
 * at least 1.3 times the other lines in room per character read (letters,
 * digits and capitals alike), 1.35 times in the height of its strokes, and
 * 1.25 times in the height of its tallest letters (tallSize). Lines of body
 * text stay within about 1.25 of each other even on a free page; a line of
 * capitals and digits ("INH R RIF S", "Ct 24 in D2") is up to about 1.45 times
 * as tall in its strokes and as wide per character as lines of small letters,
 * but its capitals are no taller than theirs. The other lines include list
 * items (a title over a checklist has nothing else to compare with), and each
 * line is compared with the lower median of the others, never with itself.
 * List items are never titles, nor is a line that reads as mostly numbers, IDs
 * and calls.
 */
function bigTitles(lines: TextLine[], raw: Map<TextLine, string>): TextLine[] {
	const text = (l: TextLine) => raw.get(l) ?? "";
	const measured = lines.filter((l) => l.items.length && text(l).length >= 3 && !text(l).includes(UNKNOWN));
	if (measured.length < 2) return [];
	// Per character over the line's own strokes (a list mark taken off the line is not counted).
	const adv = (l: TextLine) => (Math.max(...l.items.map((i) => i.b.x + i.b.w)) - Math.min(...l.items.map((i) => i.b.x))) / text(l).length;
	const lowerMedian = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
	const values = (l: TextLine) => {
		const words = text(l).split(/\s+/).filter(Boolean);
		return words.filter((w) => VALUE_WORD.test(w)).length > words.length / 2;
	};
	// Lines starting with a digit are left to the list parser: a numbered item whose
	// period the reader dropped ("2mix") is short and wide per character, like a title.
	return measured.filter((l) => {
		if (l.mark || /^\d/.test(text(l)) || /^[-–—*+•·]\s/.test(text(l)) || values(l)) return false;
		const others = measured.filter((o) => o !== l);
		return adv(l) >= 1.3 * lowerMedian(others.map(adv)) && strokeSize(l) >= 1.35 * lowerMedian(others.map(strokeSize)) && tallSize(l) >= 1.25 * lowerMedian(others.map(tallSize));
	});
}

/** A dot: under half a letter in both directions on its pen path (a fat pen still makes a dot). */
function isDotSized(it: Item, hTyp: number): boolean {
	const p = pathBox([it.s]);
	return Math.max(p.w, p.h) < 0.45 * hTyp;
}

/**
 * A line that looks like "1." followed by words is checked on the ink: when
 * the first word on its own reads as a decimal ("1.5", "0.5"), the line is
 * text that starts with a quantity, not a numbered item.
 */
async function startsWithDecimal(l: TextLine, ctx: ReadCtx): Promise<boolean> {
	const lead = leadingCluster(l.items, 0.35 * ctx.hTyp);
	if (lead.length === l.items.length) return false;
	return /^\d+[.,]\d/.test((await ctx.recognize(lead.map((i) => i.s))).text.trim());
}

/** Lines of writing whose slopes differ by this much (tan of 3 degrees) are written each their own way. */
const MIXED_SLOPES = 0.052;
/** A line on such a page is levelled when it slopes this much (tan of 1.5 degrees) and rises or falls 0.8 of a letter or more along its length. */
const LINE_SLOPE = 0.026;
/** A line's slope is sure when its letters stack this much more sharply at it than 3 degrees either way (see lineSlope). */
const SURE_SLOPE = 1.1;
/** The line above counts as carried on this many letter heights past its end (levelLines). */
const CARRIED = 4;
/**
 * A line coming closer than this share of the page's line pitch to the one above was moved down to keep
 * clear of it, and so was one coming within LOOSE pitches of it that starts more than BLANK pitches below
 * it, further than a blank line puts it (levelLines).
 */
const TIGHT = 0.9, LOOSE = 1.6, BLANK = 2.4;

/**
 * Lines that slope their own way, each turned level with the dots, bars, tails
 * and list marks that belong to it (see lineRuns). Only on a page whose long
 * lines disagree in slope by MIXED_SLOPES or more: when they agree, the page is
 * turned as a whole (pageTilt), which keeps them, and the tables and sketches
 * among them, where they were. A line is turned about its start, where it was
 * written from, and then moved up by any room it was given only to keep clear
 * of the line above (carried on along its slope a little past its end) where
 * the two run toward each other, and with the line above when that moved: once
 * level, each sits as far below the line above as it was written, which is
 * what says whether a blank line (a new paragraph) was left between them. A
 * line that runs toward the one above but stays well clear of it was written
 * where it is, so a blank line above it stays.
 */
function levelLines(strokes: Stroke[], items: Item[], all: Item[], h: number): Stroke[] {
	const runs = lineRuns(items, h);
	// Only long lines whose slope is sure say the page's lines disagree: a short or uneven one can stack about as well at any slope.
	const slopes = runs.filter((r) => r.gain >= SURE_SLOPE && r.right - r.left >= 15 * h).map((r) => r.slope);
	if (!slopes.length || Math.max(...slopes) - Math.min(...slopes) < MIXED_SLOPES) return strokes;
	const lines = runs.map((r) => ({
		r,
		at: (x: number) => r.y0 + r.slope * (x - r.x0),
		turn: r.gain >= SURE_SLOPE && Math.abs(r.slope) >= LINE_SLOPE && Math.abs(r.slope) * (r.right - r.left) >= 0.8 * h,
		shift: 0,
	}));
	type Line = (typeof lines)[number];
	const start = (l: Line) => l.at(l.r.left);
	const after = (l: Line, x: number) => (l.turn ? start(l) + l.shift : l.at(x));
	// The line right above each: the nearest one over a shared stretch at least two letters long, and
	// how close the two come (between their middles) at the near end of it. The line above counts as
	// carried on along its slope a little past its end: a writer keeps clear of where it would have run.
	const above = new Map<Line, { i: Line; closest: number; x0: number; x1: number }>();
	for (const j of lines)
		for (const i of lines) {
			const x0 = Math.max(i.r.left, j.r.left), x1 = Math.min(i.r.right + CARRIED * h, j.r.right);
			if (i === j || x1 - x0 < 2 * h || Math.min(i.r.right, j.r.right) - x0 < 2 * h) continue;
			const g0 = j.at(x0) - i.at(x0), g1 = j.at(x1) - i.at(x1);
			if (g0 > 0 && g1 > 0 && Math.min(g0, g1) < (above.get(j)?.closest ?? Infinity)) above.set(j, { i, closest: Math.min(g0, g1), x0, x1 });
		}
	// A line with other ink between it and the one above (a table, a sketch, a short line) stays where it is.
	for (const [j, a] of above) {
		const own = new Set([...j.r.items, ...a.i.r.items]);
		const between = (it: Item) => !own.has(it) && midX(it) >= a.x0 && midX(it) <= a.x1 && it.midY > a.i.at(midX(it)) + 0.5 * h && it.midY < j.at(midX(it)) - 0.5 * h;
		if (all.some(between)) above.delete(j);
	}
	// The page's line pitch: how far below the line above each line starts (where it was written from).
	// A line moved down to keep clear of the one above, or with a blank line above it, starts further
	// down, so the pitch is the lower quartile of those.
	const pitches = lines.flatMap((j) => {
		const a = above.get(j);
		return a ? [j.at(a.x0) - a.i.at(a.x0)] : [];
	});
	const pitch = [...pitches].sort((a, b) => a - b)[Math.floor((pitches.length - 1) / 4)];
	if (pitches.length)
		for (const j of [...lines].sort((a, b) => start(a) - start(b))) {
			const a = above.get(j);
			if (!j.turn || !a) continue;
			// Lines that run toward each other come closer than the pitch at one end, but were written a pitch
			// apart: a line moved down only to keep clear of the one above comes tight to it there, or about a
			// pitch from it while starting further down than a blank line would put it. One that stays a good
			// way off even where they come closest was written where it is, a blank line above it and all (a
			// new paragraph).
			const pushed = a.closest < TIGHT * pitch || (a.closest < LOOSE * pitch && j.at(a.x0) - a.i.at(a.x0) > BLANK * pitch);
			if (pushed) {
				const want = Math.max(a.closest, pitch);
				j.shift = Math.min(0, want - Math.min(start(j) - after(a.i, a.x0), start(j) - after(a.i, a.x1)));
			} else if (a.i.turn) j.shift = Math.min(0, a.i.shift); // it keeps its distance to the line above, wherever that went
		}
	const moved = new Map<Stroke, Stroke>();
	for (const l of lines) {
		if (!l.turn) continue;
		const own = l.r.items.map((i) => i.s);
		turnAbout(own, Math.atan(l.r.slope), l.r.left, start(l)).forEach((s, i) =>
			moved.set(own[i], l.shift ? { ...s, points: s.points.map(([x, y, p]): Point => [x, y + l.shift, p]) } : s),
		);
	}
	return moved.size ? strokes.map((s) => moved.get(s) ?? s) : strokes;
}

/**
 * Level a page whose writing slopes: lines that slope in different directions
 * each on their own (levelLines; not on a ruled page, whose rules keep its
 * lines apart and where a line steep enough to need it runs into the next),
 * then the page as a whole (pageTilt). Everything after this, the layout and
 * the reader's line images alike, works on the turned strokes. Slopes are
 * measured on the writing outside tables: a table drawn at an angle is read
 * square on its own (tables.ts), and turning the page by it would tilt the
 * level text around it.
 */
export function deskew(strokes: Stroke[], ruled = false): Stroke[] {
	const outside = (ss: Stroke[]) => {
		const items = ss.map(item);
		const h = typicalHeight(items.filter((i) => !asRule(i.s)));
		const boxes = findGrids(ss, h).tables.map((t) => t.box);
		return { h, all: items, items: items.filter((it) => !boxes.some((b) => centerIn(it, b))) };
	};
	const page = outside(strokes);
	const level = ruled ? strokes : levelLines(strokes, page.items, page.all, page.h);
	const { h, items } = level === strokes ? page : outside(level);
	const a = pageTilt(items, h);
	return a ? rotateStrokes(level, a) : level;
}

/**
 * Writing between these many times the normal size is laid out as it is. The
 * measure takes capitals and digits for bigger writing than they are (their
 * ink fills their height), so the bound for big writing is wide: all capitals
 * and digits at the normal size measure up to about 1.6.
 */
const SMALL_WRITING = 0.7, BIG_WRITING = 1.8;
/** Measured on table cells alone (short, mostly digits and capitals), the bounds are wider still. */
const SMALL_CELLS = 0.6, BIG_CELLS = 2.5;
/** Inked letter heights (pen included) of writing at the normal size: ruled pages' print to joined-up words. */
const NORMAL_INKED = [14, 30];
/** Big letters on lines closer than this many core heights apart are big letters, not writing zoomed in (normal writing's lines are about 6 apart). */
const MIN_SPACING = 2;

/**
 * How many times the normal size a drawing page's writing is (see
 * writingScale), or 1 when it is near enough normal to be laid out as it is.
 * Measured on the writing outside tables (a table drawn at an angle has
 * sloping rows), or on the cells when it is all in tables. The inked letters
 * must agree: brought to the normal size they must be as tall as normal
 * writing's, pen and all. So must the spacing: zooming spaces the lines out
 * with the letters, so big letters on lines packed closer than MIN_SPACING are
 * left as they are.
 */
export function writingSize(strokes: Stroke[]): number {
	const items = strokes.map(item);
	const boxes = findGrids(strokes, typicalHeight(items.filter((i) => !asRule(i.s)))).tables.map((t) => t.box);
	// Lines are found at the letters' own height: typicalHeight keeps to the sizes normal writing has.
	const h = anySizeHeight(items);
	if (!(h > 0)) return 1;
	const text = writingScale(items.filter((it) => !boxes.some((b) => centerIn(it, b))), h);
	const w = text ?? writingScale(items, h);
	if (!w || (w.scale > 1 && w.spacing !== null && w.spacing < MIN_SPACING)) return 1;
	const pen = median(strokes.map((s) => s.size), 0);
	let k = w.scale;
	if (h > pen) k = Math.min(Math.max(k, (h - pen) / (NORMAL_INKED[1] - pen)), (h - pen) / Math.max(1, NORMAL_INKED[0] - pen));
	const [small, big] = text ? [SMALL_WRITING, BIG_WRITING] : [SMALL_CELLS, BIG_CELLS];
	return k < small || k > big ? k : 1;
}

/**
 * Bring a drawing page's writing to the normal size when it is much smaller
 * or bigger (writing done zoomed in or out: the pen keeps its width while the
 * letters shrink or grow), so every layout rule measured in page units (a
 * rule's or table line's least length, the letter height's floor and the sizes
 * it is measured between) holds. Small writing is read at the normal size too,
 * where the pen no longer blots its letters; big writing is read as written
 * (the reader reads each line at the size of its letters, and a thin pen reads
 * well). Returns the strokes to lay out and the reader for them.
 */
function toNormalSize(strokes: Stroke[], recognize: Recognize): [Stroke[], Recognize] {
	const k = writingSize(strokes);
	if (k === 1) return [strokes, recognize];
	const sized = scaleStrokes(strokes, 1 / k);
	if (k < 1) return [sized, recognize];
	// By points: a copy of a laid-out stroke with another pen (an exponent read again thinner) is read as written too, with that pen.
	const written = new Map(sized.map((s, i) => [s.points, strokes[i]]));
	const asWritten = (s: Stroke) => {
		const w = written.get(s.points);
		return !w ? s : w.size === s.size ? w : { ...w, size: s.size };
	};
	const bx = pathBox(strokes).x; // scaleStrokes scales about the ink's top left
	// The reader reads the strokes as written; its character positions go back to the laid-out (sized) frame.
	return [
		sized,
		async (ss, opts) => {
			const r = await recognize(ss.map(asWritten), opts);
			return r.chars ? { ...r, chars: r.chars.map((c) => ({ ...c, x0: bx + (c.x0 - bx) / k, x1: bx + (c.x1 - bx) / k })) } : r;
		},
	];
}

export async function inkToMarkdown(strokes: Stroke[], recognize: Recognize, hints: LayoutHints = {}): Promise<string> {
	strokes = deskew(strokes, !!hints.ruledPitch);
	// A ruled page is written at the ruling's size; a drawing canvas can be zoomed.
	if (!hints.ruledPitch) [strokes, recognize] = toNormalSize(strokes, recognize);
	const { tables, sketches, free, groupOf, hTable } = await findRegions(strokes, recognize);
	const hTyp = typicalHeight(free.length ? free : strokes.map(item));
	// Flat lines a few letters long or more, straight or wavy: a short word's underline can be shorter
	// than a separator, so these are tried as underlines before they count as text.
	const short = Math.min(MIN_RULE, 2.5 * hTyp);
	const rules = free.filter((i) => asRule(i.s, short)?.dir === "h" || isFlatLine(i.s, hTyp, short));
	const text = free.filter((i) => !rules.includes(i));
	const lines = clusterLines(text, hTyp);
	const separators = placeRules(lines, rules, hTyp, (r) => !!asRule(r.s) || isFlatLine(r.s, hTyp));
	for (const l of lines) {
		// A line through the middle of a word strikes it out.
		const [top, bot] = [median(l.items.map((i) => i.b.y), l.top), median(l.items.map((i) => i.b.y + i.b.h), l.bottom)];
		for (const r of l.items) {
			if (l.spans?.some((s) => s.includes(r)) || !isStraight(r.s)) continue;
			const struck = struckBy(r, l.items, [top, bot], hTyp);
			if (struck) (l.spans ??= []).push([r, ...struck]);
		}
		takeMark(l, hTyp);
		const groups = new Set(l.items.map((i) => groupOf.get(i)));
		if (groups.size === 1) l.group = [...groups][0];
	}
	const order = new Map(strokes.map((s, i) => [s, i]));
	const ctx: ReadCtx = { recognize, hTyp, pageJoined: pageIsJoinedUp([...text, ...tables.flatMap((t) => t.cells.flat(2))], hTyp), order };
	const tableCtx: ReadCtx = { ...ctx, hTyp: hTable, opts: { cell: true } };

	// Lay out lines, tables, separators and sketches top to bottom. Text written beside a
	// sketch stays together: a label level with its top third goes before it, writing that
	// starts further down goes after it. A line never moves past a table or rule written
	// between it and that point (a tall drawing beside notes and a table).
	const lineY = new Map(lines.map((l) => [l, l.cy]));
	const fixedY = [...tables.map(({ t }) => t.box.y + t.box.h / 2), ...separators];
	const sketchY = sketches.map((g) => {
		const e = extent(g);
		const key = e.top + (e.bottom - e.top) / 3;
		const beside = lines.filter((l) => l.cy > e.top && l.cy < e.bottom && (l.left >= e.right - 0.5 * hTyp || l.right <= e.left + 0.5 * hTyp));
		const before = beside.length && beside[0].cy < key;
		beside.forEach((l, i) => {
			const y = key + (before ? i - beside.length : i + 1) * 1e-3;
			if (!fixedY.some((f) => f > Math.min(l.cy, y) && f < Math.max(l.cy, y))) lineY.set(l, y);
		});
		return key;
	});
	type Block = { y: number; line?: TextLine; md?: () => Promise<string> };
	const blocks: Block[] = [
		...lines.map((l): Block => ({ y: lineY.get(l)!, line: l })),
		...tables.map(({ t, cells }): Block => ({ y: t.box.y + t.box.h / 2, md: () => tableToMarkdown(cells, tableCtx) })),
		...separators.map((y): Block => ({ y, md: async () => "---" })),
		...sketchY.map((y): Block => ({ y, md: async () => DRAWING })),
	].sort((a, b) => a.y - b.y);

	// Read every line first: a title is told by its size per character read.
	const raw = new Map<TextLine, string>();
	for (const l of lines) {
		let t = l.items.length ? await readInk(l.items, ctx, l.spans) : "";
		// Ink that reads as nothing still says something was written there (a lone straight line is a mark, not a word).
		const lineMark = l.items.every((i) => isStraight(i.s) && Math.max(i.b.w, i.b.h) >= 2 * hTyp);
		if (!t && !l.mark && !lineMark && l.items.some((i) => Math.max(i.b.w, i.b.h) >= 0.5 * hTyp)) t = UNKNOWN;
		// Dots alone on a line (i dots that drifted off their words, a pen tap) are not a paragraph or a list item.
		if (l.mark?.kind !== "box" && l.mark?.kind !== "checked" && !/[\p{L}\p{N}]/u.test(t) && t !== UNKNOWN && l.items.every((i) => isDotSized(i, hTyp))) {
			t = "";
			l.mark = undefined;
		}
		raw.set(l, t);
	}
	for (const l of bigTitles(lines, raw)) l.heading = true;

	const gap = paragraphBreakPitch(lines, hTyp, hints);
	const parts: string[] = [];
	let run: Entry[] = [];
	const flush = () => {
		if (run.length) parts.push(assemble(run, gap, hTyp));
		run = [];
	};
	for (const b of blocks) {
		if (!b.line) {
			flush();
			parts.push(await b.md!());
			continue;
		}
		const l = b.line;
		const t = raw.get(l)!;
		if (l.heading) {
			flush();
			if (t) parts.push(`## ${t.replace(/^#+\s*/, "")}`);
			continue;
		}
		if (!t && !l.mark) continue;
		const numbered = !NUM_TEXT.test(t) || !(await startsWithDecimal(l, ctx));
		run.push(parseLine(l, t, hTyp, numbered));
	}
	flush();
	return parts.filter(Boolean).join("\n\n");
}
