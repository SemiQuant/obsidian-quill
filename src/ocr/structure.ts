/**
 * Page structure from stroke geometry and read text: rules and underlines,
 * list marks (dots, dashes, small circles, check boxes), numbered lists,
 * nesting, paragraphs. The one list parser.
 * Pure module (no DOM, no Obsidian).
 */
import { Box } from "../stroke";
import { Stroke } from "../types";
import { Item, chord, isStraight, median, pathBox, pathLength, samples } from "./ink";
import { TextLine, toTextLine } from "./lines";
import { struckBy } from "./placeholders";

// ---------- rules ----------

/**
 * Place each free horizontal line (straight or wavy): through the middle of a
 * line it strikes words out (or is a long dash), just under most of a line
 * from its first word on it underlines a heading, under part of a line it
 * underlines a word (kept with the line), and otherwise a long one is a
 * separator. Returns the separators' y positions; a short stroke that is none
 * of these goes back into the text as its own line.
 */
export function placeRules(lines: TextLine[], rules: Item[], hTyp: number, isLong: (r: Item) => boolean): number[] {
	const separators: number[] = [];
	const leftover: Item[] = [];
	// Each line's core band: median top and bottom of its strokes (ignores ascenders/descenders).
	const core = new Map<TextLine, [number, number]>(
		lines.map((l) => [l, [median(l.items.map((i) => i.b.y), l.top), median(l.items.map((i) => i.b.y + i.b.h), l.bottom)]])
	);
	const attach = (l: TextLine, r: Item) => Object.assign(l, toTextLine([...l.items, r], l.cy), { heading: l.heading, group: l.group, spans: l.spans });
	for (const r of rules) {
		const y = r.midY;
		const crossing = lines.find((l) => {
			const [t, b] = core.get(l)!;
			const m = 0.2 * (b - t);
			return y > t + m && y < b - m && r.b.x < l.right && r.b.x + r.b.w > l.left;
		});
		if (crossing) {
			const struck = struckBy(r, crossing.items, core.get(crossing)!, hTyp);
			attach(crossing, r);
			if (struck) (crossing.spans ??= []).push([r, ...struck]);
			continue;
		}
		const above = lines
			.filter((l) => {
				const [t, b] = core.get(l)!;
				return y >= b - 0.2 * (b - t) && y <= l.bottom + 0.9 * hTyp;
			})
			.filter((l) => Math.min(l.right, r.b.x + r.b.w) - Math.max(l.left, r.b.x) > 0)
			.sort((a, b) => b.cy - a.cy)[0];
		const covered = above ? (Math.min(above.right, r.b.x + r.b.w) - Math.max(above.left, r.b.x)) / (above.right - above.left) : 0;
		// A heading's underline starts under its first word; one that starts later underlines a word
		// for emphasis, even when that word is most of a short line ("RIF resistant").
		const fromStart = above && r.b.x < Math.max(...leadingCluster(above.items, 0.35 * hTyp).map((i) => i.b.x + i.b.w));
		if (above && covered > 0.5 && fromStart) above.heading = true;
		else if (above) attach(above, r);
		else if (isLong(r)) separators.push(y);
		else leftover.push(r);
	}
	for (const r of leftover) lines.splice(lines.filter((l) => l.cy < r.midY).length, 0, toTextLine([r], r.midY));
	return separators;
}

// ---------- list marks ----------

/** The strokes at the start of a line up to the first clear gap: a list mark, or else the first word. */
export function leadingCluster(items: Item[], minGap: number): Item[] {
	const out = [items[0]];
	let right = items[0].b.x + items[0].b.w;
	for (const it of items.slice(1)) {
		if (it.b.x > right + minGap) break;
		out.push(it);
		right = Math.max(right, it.b.x + it.b.w);
	}
	return out;
}

/** A dot: tiny in both directions (a period-sized tap or blob), measured on the pen path. */
function isDot(p: Box, hTyp: number): boolean {
	return Math.max(p.w, p.h) < 0.45 * hTyp;
}

/** A dash: one short, flat stroke, about a letter wide. */
function isDash(strokes: Stroke[], p: Box, hTyp: number): boolean {
	return strokes.length === 1 && p.w >= 0.4 * hTyp && p.w <= 2 * hTyp && p.h < 0.3 * p.w && p.h < 0.4 * hTyp;
}

/** A small circle: one closed, round stroke smaller than the letters (an "o" or "a" is about a letter high). */
function isCircle(strokes: Stroke[], p: Box, hTyp: number): boolean {
	if (strokes.length !== 1) return false;
	const s = strokes[0].points, size = Math.max(p.w, p.h);
	const gap = Math.hypot(s[s.length - 1][0] - s[0][0], s[s.length - 1][1] - s[0][1]);
	return size >= 0.3 * hTyp && size < 0.8 * hTyp && Math.min(p.w, p.h) > 0.6 * size && gap < 0.35 * size && pathLength(strokes[0]) > 2.4 * size;
}

/**
 * Whether strokes trace a square: about letter sized, every point close to the
 * outline, all four sides drawn along most of their length, and a sharp corner
 * at each end. Corners tell a box from a circle or the round side of a D: the
 * nearest point to a bounding-box corner, counted as distance along x plus along
 * y, is 0.29 of the width for a circle but under 0.2 for a square tilted by up
 * to about 10 degrees. The outline and sides tell a box from letters like E or H
 * (a stroke through the middle, or a side missing).
 */
function isSquare(frame: Stroke[], hTyp: number): boolean {
	const p = pathBox(frame);
	const size = Math.max(p.w, p.h);
	if (size < 0.5 * hTyp || size > 2.5 * hTyp || Math.min(p.w, p.h) < 0.6 * size) return false;
	const band = 0.15 * size, bins = 20;
	const sides = [new Set<number>(), new Set<number>(), new Set<number>(), new Set<number>()]; // top, right, bottom, left
	const corners = [Infinity, Infinity, Infinity, Infinity]; // top-right, bottom-right, bottom-left, top-left
	let near = 0;
	const pts = samples(frame, size / 50);
	for (const [x, y] of pts) {
		const bx = Math.min(bins - 1, Math.floor(((x - p.x) / Math.max(1e-6, p.w)) * bins));
		const by = Math.min(bins - 1, Math.floor(((y - p.y) / Math.max(1e-6, p.h)) * bins));
		const d = [y - p.y, p.x + p.w - x, p.y + p.h - y, x - p.x];
		if (Math.min(...d) < band) near++;
		d.forEach((di, k) => {
			if (di < band) sides[k].add(k % 2 ? by : bx);
			corners[k] = Math.min(corners[k], di + d[(k + 1) % 4]);
		});
	}
	return near >= 0.85 * pts.length && sides.every((s) => s.size >= 0.7 * bins) && corners.every((c) => c < 0.22 * size);
}

/** Share of a stroke's points inside the box shrunk by 15% on every side (a tick or cross drawn in it). */
function insideShare(s: Stroke, b: Box): number {
	const mx = 0.15 * b.w, my = 0.15 * b.h;
	const pts = samples([s], Math.max(1, b.w / 40));
	return pts.filter(([x, y]) => x > b.x + mx && x < b.x + b.w - mx && y > b.y + my && y < b.y + b.h - my).length / pts.length;
}

/**
 * Strokes that sit side by side rather than make one outline: two letters
 * written close together ("D3", "O3": a round-sided letter and a flat-topped
 * digit) can trace a square between them. However a box is drawn (one stroke,
 * two corners, four sides), one of its strokes runs along the top or bottom,
 * across most of its width; a letter or digit covers only its own part.
 */
function sideBySide(frame: Stroke[], box: Box): boolean {
	return frame.every((s) => pathBox([s]).w < 0.75 * box.w);
}

/**
 * Find a check box at the start of a line. People often write right up against
 * the box, so this looks at the first few strokes rather than the first gap. A
 * box may take one to four strokes and a tick may stick out of it, so every
 * subset of those strokes is tried as the frame and the biggest square wins.
 * Returns the box and the strokes that make it and its tick, or null.
 */
function findCheckbox(items: Item[], hTyp: number): { kind: "box" | "checked"; box: Box; used: Set<Stroke> } | null {
	const left = items[0].b.x;
	const near = items.filter((i) => i.b.x < left + 2.5 * hTyp).slice(0, 6).map((i) => i.s);
	let best: { frame: Stroke[]; box: Box } | null = null;
	for (let mask = 1; mask < 1 << near.length; mask++) {
		const frame = near.filter((_, i) => mask & (1 << i));
		const p = pathBox(frame);
		if (p.x > left + 0.5 * hTyp || (best && p.w * p.h <= best.box.w * best.box.h)) continue;
		if (isSquare(frame, hTyp) && !sideBySide(frame, p)) best = { frame, box: p };
	}
	if (!best) return null;
	const { frame, box } = best;
	const ticks = near.filter((s) => !frame.includes(s) && insideShare(s, box) >= 0.25);
	return { kind: ticks.length ? "checked" : "box", box, used: new Set([...frame, ...ticks]) };
}

/** Times a stroke crosses itself (pen points thinned to about a twentieth of its size apart). */
function selfCrossings(s: Stroke): number {
	const b = pathBox([s]);
	const q = samples([s], Math.max(1, Math.max(b.w, b.h) / 20));
	const side = (a: number[], b2: number[], c: number[]) => Math.sign((b2[0] - a[0]) * (c[1] - a[1]) - (b2[1] - a[1]) * (c[0] - a[0]));
	let n = 0;
	for (let i = 1; i < q.length; i++)
		for (let j = i + 2; j < q.length; j++)
			if (side(q[i - 1], q[i], q[j - 1]) * side(q[i - 1], q[i], q[j]) < 0 && side(q[j - 1], q[j], q[i - 1]) * side(q[j - 1], q[j], q[i]) < 0) n++;
	return n;
}

/**
 * A star, asterisk or arrow drawn beside a line to flag it: no part of the
 * text. A star is one stroke that crosses itself three or more times (a
 * five-point star crosses five times; letters and digits at most once or
 * twice), an asterisk three or more short straight strokes crossing at one
 * point, an arrow a straight sideways shaft over a letter long with its head
 * drawn at the right end.
 */
export function isMarginMark(lead: Item[], hTyp: number): boolean {
	if (lead.length > 4) return false;
	const p = pathBox(lead.map((i) => i.s));
	if (p.h > 2 * hTyp || p.w > 4 * hTyp) return false;
	const size = Math.max(p.w, p.h);
	const star = lead.length === 1 && p.w > 0.4 * hTyp && p.h > 0.4 * hTyp && p.w < 2.5 * hTyp && Math.min(p.w, p.h) > 0.6 * size && chord(lead[0].s) < 0.35 * size;
	if (star && selfCrossings(lead[0].s) >= 3) return true;
	if (lead.length >= 3 && lead.every((i) => isStraight(i.s) && Math.max(i.b.w, i.b.h) < 1.5 * hTyp)) {
		const cx = p.x + p.w / 2, cy = p.y + p.h / 2;
		if (lead.every((i) => Math.hypot(i.b.x + i.b.w / 2 - cx, i.b.y + i.b.h / 2 - cy) < 0.25 * Math.max(p.w, p.h))) return true;
	}
	const shaft = lead.find((i) => {
		const b = pathBox([i.s]);
		return isStraight(i.s) && b.w >= hTyp && b.h <= 0.25 * b.w;
	});
	if (!shaft || lead.length < 2 || lead.length > 3) return false;
	const tip = shaft.b.x + shaft.b.w;
	return lead.every((i) => i === shaft || (Math.abs(i.b.x + i.b.w - tip) < 0.5 * hTyp && i.b.w < hTyp && Math.abs(i.b.y + i.b.h / 2 - shaft.midY) < 0.6 * hTyp));
}

/**
 * Take a list mark (dot, dash, small circle or check box) off the start of a
 * line, and drop a star, asterisk or arrow drawn in the margin beside it. The
 * mark must sit within the height of the letters (not a quote mark or a
 * descender), and a bullet must be set apart from the words by a gap, a dash
 * by a full space so a minus sign ("-20C") stays text.
 */
export function takeMark(l: TextLine, hTyp: number): void {
	if (l.items.length < 2) return;
	const top = median(l.items.map((i) => i.b.y), l.top), bottom = median(l.items.map((i) => i.b.y + i.b.h), l.bottom);
	const level = (p: Box) => p.y + p.h / 2 > top - 0.25 * hTyp && p.y + p.h / 2 < bottom + 0.25 * hTyp;
	const lead = leadingCluster(l.items, 0.35 * hTyp);
	const rest = l.items.slice(lead.length);
	if (rest.length && isMarginMark(lead, hTyp)) {
		l.items = rest;
		l.left = Math.min(...rest.map((i) => i.b.x));
		return takeMark(l, hTyp);
	}
	if (l.heading) return;
	const box = findCheckbox(l.items, hTyp);
	if (box && level(box.box)) {
		l.mark = { kind: box.kind, x: box.box.x };
		l.items = l.items.filter((i) => !box.used.has(i.s));
		return;
	}
	if (!rest.length) return;
	const strokes = lead.map((i) => i.s);
	const p = pathBox(strokes);
	const gap = rest[0].b.x - Math.max(...lead.map((i) => i.b.x + i.b.w));
	const bullet = isDot(p, hTyp) || (isDash(strokes, p, hTyp) && gap > 0.5 * hTyp) || isCircle(strokes, p, hTyp);
	if (bullet && level(p)) {
		l.mark = { kind: "bullet", x: p.x };
		l.items = rest;
	}
}

// ---------- reading lines into list entries ----------

export type Kind = "text" | "bullet" | "box" | "checked" | "numbered";

/** One line of text with its list role and where its mark and words start. */
export interface Entry {
	kind: Kind;
	text: string;
	num?: number;
	lettered?: boolean; // a sub-step written "a." under a numbered item
	markX: number;
	textX: number;
	cy: number;
	group?: number;
}

// Bullet characters the recognizer may return when a mark was not caught from the
// strokes. Dashes, "*" and "+" count only before a space ("-20C", "+ve" are text),
// a dot only before a space or a letter (".5 mL" is text).
const BULLET_TEXT = /^(?:[•·∙●○◦]\s*|[-–—*+](?=\s)\s*|\.(?=\s|\p{L})\s*)/u;
// Check boxes read as text: "[ ]", "[x]", or a box character (口 is the CJK look-alike).
const BOX_TEXT = /^(?:\[\s?\]|[□☐口])\s*/;
const CHECKED_TEXT = /^(?:\[[xX✓✔]\]|[☑☒✅])\s*/;
// "1." or "1)" before the words. A period followed by a digit is a decimal ("1.5 mL") unless what
// follows is itself a decimal ("2. 0.5 µL" read as "2.0.5 µL").
export const NUM_TEXT = /^(\d{1,2})(?:\)|\.(?!\d)|\.(?=\d+[.,]\d))\s*(.*)$/;
/**
 * The text after a list number the recognizer misread ("Z." for 2, "&." for 8,
 * "()" for 5, "1O." for 10), or undefined. Any one character will do, as the
 * line's position already says it is an item; two need a digit, so "No. 5" and
 * "Dr. Lee" stay text; and digits with a decimal point ("2.5 mL") stay a number.
 */
function afterMisreadNumber(text: string): string | undefined {
	const m = text.match(/^(\S\S?)([.,)])(\s*)(\S.*)$/u);
	if (!m) return undefined;
	const [, token, punct, space, rest] = m;
	if (token.length === 2 && !/\d/.test(token)) return undefined;
	if (/^\d+$/.test(token) && punct !== ")" && !space && /^\d/.test(rest)) return undefined;
	if (zeroBeforeNumber(token, rest)) return undefined;
	return rest;
}

/**
 * "0." or "00" before a number is no list number (no list starts at 0): it is
 * a term or ID the reader took for zeros, "OD 0.5" read as "0. 0.5".
 */
const zeroBeforeNumber = (num: string, rest: string) => /^0+$/.test(num) && /^[\d.,]/.test(rest);
// A quantity, not a list number: "3 mL is enough" under "2. add buffer" stays text.
const UNIT_AFTER_NUMBER = /^(?:[µu]?[lL]|[mn][lL]|[pnµum]?[gM]|[nµum]m|s|sec|min|h|hrs?|°?C|x|rpm|bp|kb|%)(?![\p{L}\d])/u;

/**
 * The line's text if it starts with the expected item number k written without its
 * period, which the reader often drops: "2 spike...", "2spike". Not when what
 * follows the number is a unit, so "3 mL ..." stays a sentence.
 */
function ownNumber(text: string, k: number): string | undefined {
	const m = text.match(new RegExp(`^${k}(?:([.,)])\\s*|\\s+(?=\\p{L})|(?=\\p{L}))(\\D.*)$`, "u"));
	if (!m) return undefined;
	if (!m[1] && UNIT_AFTER_NUMBER.test(m[2])) return undefined;
	return m[2];
}

// Under a numbered item: lettered sub-steps "a." or "b)".
const LETTER_TEXT = /^\(?([a-zA-Z])[.)]\s*(\S.*)$/;

/** Work out a line's list role from its drawn mark, or failing that from its text. `numbered` false vetoes "1." from text. */
export function parseLine(l: TextLine, raw: string, hTyp: number, numbered = true): Entry {
	// Where the words start: right after the drawn mark, or after the first word ("1.", "-") when the mark is text.
	const lead = l.items.length ? leadingCluster(l.items, 0.35 * hTyp) : [];
	const after = l.mark ? l.items[0] : l.items[lead.length];
	const base = { markX: l.mark?.x ?? l.left, textX: after?.b.x ?? l.right, cy: l.cy, group: l.group };
	const text = raw.trim();
	if (l.mark) return { ...base, kind: l.mark.kind, text: text.replace(BULLET_TEXT, "") };
	if (CHECKED_TEXT.test(text)) return { ...base, kind: "checked", text: text.replace(CHECKED_TEXT, "") };
	if (BOX_TEXT.test(text)) return { ...base, kind: "box", text: text.replace(BOX_TEXT, "") };
	if (BULLET_TEXT.test(text)) return { ...base, kind: "bullet", text: text.replace(BULLET_TEXT, "") };
	const num = numbered ? text.match(NUM_TEXT) : null;
	if (num && !zeroBeforeNumber(num[1], num[2])) return { ...base, kind: "numbered", num: Number(num[1]), text: num[2] };
	return { ...base, kind: "text", text: text };
}

/**
 * Nesting depth of each list item from how far its mark is indented: further
 * right than the open level by more than tol opens a deeper level, further left
 * closes levels until one lines up.
 */
export function listDepths(xs: number[], tol: number): number[] {
	const stack: number[] = [];
	return xs.map((x) => {
		while (stack.length && x < stack[stack.length - 1] - tol) stack.pop();
		if (!stack.length || x > stack[stack.length - 1] + tol) stack.push(x);
		return stack.length - 1;
	});
}

const isList = (k: Kind) => k !== "text";
// Top-level items of another family start a new list: a to-do list next to a bullet list is two lists.
const family = (k: Kind) => (k === "numbered" ? "ol" : k === "bullet" ? "ul" : "task");

/**
 * Where a list starts, voted from its items' numbers less their places (num -
 * k): the most common vote; on a tie 1 when it is among them (nearly every
 * hand-written list starts at 1), else the lower middle of the votes. One
 * misread digit ("7." for "1." in a list of two) never renumbers the list.
 */
export function listStart(votes: number[]): number {
	if (!votes.length) return 1;
	const count = new Map<number, number>();
	for (const v of votes) count.set(v, (count.get(v) ?? 0) + 1);
	const most = Math.max(...count.values());
	const top = [...count.keys()].filter((v) => count.get(v) === most);
	if (top.length === 1) return top[0];
	if (top.includes(1)) return 1;
	const s = [...votes].sort((a, b) => a - b);
	return s[Math.floor((s.length - 1) / 2)];
}

/**
 * Number the items of each ordered list 1, 2, 3... from where the writer
 * started. The start is voted from all items (listStart), so one misread digit
 * ("Z." for "2.") changes nothing.
 */
function renumber(items: { kind: Kind; depth: number; num?: number }[]): void {
	const open = new Map<number, number[]>(); // depth -> indices of the current run of numbered siblings
	const runs: number[][] = [];
	items.forEach((it, i) => {
		for (const d of [...open.keys()]) if (d > it.depth || (d === it.depth && it.kind !== "numbered")) open.delete(d);
		if (it.kind !== "numbered") return;
		let run = open.get(it.depth);
		if (!run) {
			run = [];
			runs.push(run);
			open.set(it.depth, run);
		}
		run.push(i);
	});
	for (const run of runs) {
		const start = listStart(run.map((i, k) => (items[i].num ?? NaN) - k).filter(Number.isFinite));
		run.forEach((i, k) => (items[i].num = Math.max(0, start + k)));
	}
}

/** Markdown for a run of list items: nesting from indentation, a new list where the top-level kind changes. */
function listMarkdown(run: Entry[], hTyp: number): string {
	const depths = listDepths(run.map((e) => e.markX), 0.75 * hTyp);
	const items = run.map((e, i) => ({ ...e, depth: depths[i] }));
	renumber(items);
	const blocks: string[][] = [];
	const indent: string[] = []; // indent of the content under the open item at each depth
	let fam = "";
	for (const it of items) {
		if (it.depth === 0 && family(it.kind) !== fam) blocks.push([]);
		if (it.depth === 0) fam = family(it.kind);
		if (!blocks.length) blocks.push([]);
		const pad = indent.slice(0, it.depth).join("");
		const marker = it.kind === "numbered" ? `${it.num}. ` : it.kind === "box" ? "- [ ] " : it.kind === "checked" ? "- [x] " : "- ";
		indent[it.depth] = " ".repeat(it.kind === "numbered" ? marker.length : 2);
		blocks[blocks.length - 1].push(pad + marker + it.text);
	}
	return blocks.map((b) => b.join("\n")).join("\n\n");
}

/**
 * Recover numbered items whose number was misread, using their neighbors: a
 * line next to a numbered item, starting at the same indent with a short
 * digit-like token and a period ("Z. spin"), or with the very number expected
 * there and its period lost but no space either ("3spin"), is an item too
 * ("3 mL is enough" under "2. add buffer" stays text); one indented under it
 * starting with a letter ("a. weigh") is a sub-step. The numbers themselves are
 * redone by renumber().
 */
function repairNumbering(entries: Entry[], gap: number, hTyp: number): void {
	const tol = 0.75 * hTyp;
	const repair = (e: Entry, i: number): boolean => {
		if (e.kind !== "text" && e.kind !== "bullet") return false;
		const prev = entries[i - 1], next = entries[i + 1];
		const near = [prev, next].filter((n) => n?.kind === "numbered" && Math.abs(n.cy - e.cy) <= gap && n.group === e.group);
		const level = near.filter((n) => Math.abs(n.markX - e.markX) < tol);
		const expected = level.map((n) => (n === prev ? n.num! + 1 : n.num! - 1)).filter((k) => Number.isFinite(k) && k >= 0);
		// A "3." read as a bullet sign, squeezed between two numbered items at the same indent,
		// is item 3. The mark may sit on the number's period, so compare where the text starts too.
		if (e.kind === "bullet") {
			const aligned = near.filter((n) => Math.abs(n.textX - e.textX) < tol || Math.abs(n.markX - e.markX) < 2 * tol);
			const sandwiched = aligned.length === 2 && (expected.length < 2 || expected[0] === expected[1]);
			if (sandwiched) Object.assign(e, { kind: "numbered", num: NaN, lettered: false });
			return sandwiched;
		}
		const under = near.some((n) => e.markX > n.markX + tol);
		const afterLetter = level.some((n) => n.lettered);
		const own = expected.map((k) => ownNumber(e.text, k)).find((t) => t !== undefined);
		const digit = level.length && !afterLetter ? (afterMisreadNumber(e.text) ?? own) : undefined;
		const letter = digit === undefined && (under || afterLetter) ? e.text.match(LETTER_TEXT)?.[2] : undefined;
		const text = digit ?? letter;
		if (text !== undefined) Object.assign(e, { kind: "numbered", num: NaN, lettered: letter !== undefined, text });
		return text !== undefined;
	};
	// Repeat so a run of misread items next to one good item is recovered from either side.
	while (entries.map(repair).some(Boolean));
}

/** A text line right after a list item and indented past its mark is the item's text wrapping onto the next line. */
function continues(prev: Entry, e: Entry, hTyp: number): boolean {
	return isList(prev.kind) && e.kind === "text" && e.markX > prev.markX + 0.5 * hTyp && e.markX > prev.textX - 0.75 * hTyp;
}

/**
 * Group read lines into paragraphs and lists. A new block starts where the
 * space between lines reaches `gap`, where text turns into a list or back,
 * and around a boxed or framed note.
 */
export function assemble(entries: Entry[], gap: number, hTyp: number): string {
	repairNumbering(entries, gap, hTyp);
	const out: string[] = [];
	let run: Entry[] = [];
	for (const e of entries) {
		const prev = run[run.length - 1];
		if (prev && e.cy - prev.cy < gap && prev.group === e.group && continues(prev, e, hTyp)) {
			prev.text = `${prev.text} ${e.text}`;
			prev.cy = e.cy;
			continue;
		}
		if (prev && (e.cy - prev.cy >= gap || isList(e.kind) !== isList(prev.kind) || prev.group !== e.group)) {
			out.push(blockMarkdown(run, hTyp));
			run = [];
		}
		run.push(e);
	}
	if (run.length) out.push(blockMarkdown(run, hTyp));
	return out.filter(Boolean).join("\n\n");
}

function blockMarkdown(run: Entry[], hTyp: number): string {
	return isList(run[0].kind) ? listMarkdown(run, hTyp) : run.map((e) => e.text).join("\n");
}

/** What the caller knows about the page that the ink alone does not say. */
export interface LayoutHints {
	/** Spacing of the ruled lines people write between (writing pages); leave unset for free layout. */
	ruledPitch?: number;
}

/**
 * Smallest distance between two lines' centers that starts a new paragraph.
 * Ruled page: a skipped ruled line (1.5 pitches sits halfway between writing on
 * the next rule and skipping one), unless the letters are too big for the
 * ruling to mean anything. Free layout: well past the page's tightest line
 * pitch (taken as the normal pitch inside a paragraph), kept within 3.6 to 4.8
 * letter heights. Normal line spacing is about 2.5 to 3.5 letter heights and a
 * blank line adds at least another 1.5, so the bounds stop a page with no
 * paragraph breaks, or with nothing but breaks, from setting its own scale.
 */
export function paragraphBreakPitch(lines: TextLine[], hTyp: number, hints: LayoutHints): number {
	const ruled = hints.ruledPitch;
	if (ruled && hTyp < 0.6 * ruled) return 1.5 * ruled;
	const tightest = Math.min(...lines.slice(1).map((l, i) => l.cy - lines[i].cy), Infinity);
	return Math.min(4.8 * hTyp, Math.max(3.6 * hTyp, 1.45 * tightest));
}
