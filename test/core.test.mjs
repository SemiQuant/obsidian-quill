// Bundles the pure modules with esbuild and checks format round-trips and output placement.
import { test } from "node:test";
import assert from "node:assert/strict";
import esbuild from "esbuild";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const out = join(mkdtempSync(join(tmpdir(), "qm-")), "core.mjs");
await esbuild.build({
	stdin: {
		contents: `export * from "./src/blocks"; export * from "./src/format"; export * from "./src/stroke";`,
		resolveDir: process.cwd(),
		loader: "ts",
	},
	bundle: true,
	format: "esm",
	platform: "node",
	outfile: out,
	logLevel: "silent",
});
const m = await import(out);

test("svg round-trip keeps strokes and transcript, survives ]]>", () => {
	const doc = m.emptyDoc("writing");
	doc.strokes = [{ tool: "pen", color: "auto", size: 4, points: [[10, 10, 0.5], [50.123, 40.456, 0.7]] }];
	doc.transcript = "a ]]> b <tag> & | x |";
	const svg = m.serialize(doc);
	assert.match(svg, /<path d="M/);
	const back = m.parse(svg);
	assert.equal(back.transcript, doc.transcript);
	assert.deepEqual(back.strokes[0].points[1], [50.12, 40.46, 0.7]);
});

test("drawing svg viewBox covers content", () => {
	const doc = m.emptyDoc("drawing");
	doc.strokes = [{ tool: "pen", color: "#f00", size: 4, points: [[-100, -50, 0.5], [200, 300, 0.5]] }];
	assert.match(m.serialize(doc), /viewBox="-122 -72/);
});

const note = "# Note\n\n```quill-writing\nfile: Ink/Writing/a.svg\n```\nafter\n";

test("below: inserts then replaces the same region", () => {
	const e1 = m.computeEdit(note, "Ink/Writing/a.svg", "first", "below");
	const t1 = note.slice(0, e1.from) + e1.insert + note.slice(e1.to);
	assert.ok(t1.includes("%% quill-output: Ink/Writing/a.svg %%\n\nfirst\n\n%% /quill-output %%\nafter"));
	const e2 = m.computeEdit(t1, "Ink/Writing/a.svg", "| a |\n|---|\n| 1 |", "below");
	const t2 = t1.slice(0, e2.from) + e2.insert + t1.slice(e2.to);
	assert.ok(!t2.includes("first"));
	assert.equal(t2.split("quill-output:").length, 2);
	assert.ok(t2.endsWith("%% /quill-output %%\nafter\n"));
});

test("below: re-converting the first of adjacent blocks leaves the next one alone", () => {
	const two = "```quill-writing\nfile: a.svg\n```\n%% quill-output: a.svg %%\n\nold a\n\n%% /quill-output %%\n```quill-writing\nfile: b.svg\n```\n%% quill-output: b.svg %%\n\nold b\n\n%% /quill-output %%\n";
	const e = m.computeEdit(two, "a.svg", "new a", "below");
	const t = two.slice(0, e.from) + e.insert + two.slice(e.to);
	assert.equal(t, two.replace("old a", "new a"));
});

test("replace swaps the block", () => {
	const e = m.computeEdit(note, "Ink/Writing/a.svg", "text", "replace");
	assert.equal(note.slice(0, e.from) + e.insert + note.slice(e.to), "# Note\n\ntext\nafter\n");
});

test("missing block returns null; multiple blocks found", () => {
	assert.equal(m.computeEdit(note, "nope.svg", "x", "below"), null);
	const two = note + "\n~~~quill-drawing\nfile: d.svg\n~~~\n";
	assert.deepEqual(m.findBlocks(two).map((b) => [b.type, b.file]), [["writing", "Ink/Writing/a.svg"], ["drawing", "d.svg"]]);
});

test("hash changes with strokes", () => {
	const s = [{ tool: "pen", color: "auto", size: 4, points: [[0, 0, 0.5]] }];
	assert.notEqual(m.hashStrokes(s), m.hashStrokes([]));
});

test("layout: heading, paragraph, bullets, table, rule", async () => {
	const out2 = out.replace("core.mjs", "layout.mjs");
	await esbuild.build({ entryPoints: ["src/ocr/layout.ts"], bundle: true, format: "esm", platform: "node", outfile: out2, logLevel: "silent" });
	const { inkToMarkdown } = await import(out2);
	// A "word" is one stroke whose color carries its text; the fake recognizer reads them left to right.
	const word = (text, x, y, w = 60, h = 30) => ({ tool: "pen", color: text, size: 3, points: [[x, y + h, .5], [x + w / 3, y, .5], [x + 2 * w / 3, y + h, .5], [x + w, y + h / 2, .5]] });
	const line = (x0, y0, x1, y1) => ({ tool: "pen", color: "RULE", size: 3, points: Array.from({ length: 11 }, (_, i) => [x0 + (x1 - x0) * i / 10, y0 + (y1 - y0) * i / 10, 0.5]) });
	const dot = (x, y) => ({ tool: "pen", color: "DOT", size: 3, points: [[x, y, .5], [x + 3, y + 2, .5]] });
	const rec = async (strokes) => {
		const text = strokes.filter((s) => !["RULE", "DOT"].includes(s.color)).sort((a, b) => a.points[0][0] - b.points[0][0]).map((s) => s.color).join(" ");
		return { text, words: text.split(" ").map((w) => ({ text: w, conf: 0.99 })), conf: 0.99 };
	};
	const strokes = [
		word("Title", 20, 10), line(15, 48, 120, 48), // underlined heading
		word("one", 20, 70), word("two", 100, 70), // paragraph line 1
		word("three", 20, 120), // paragraph line 2
		dot(25, 225), word("milk", 50, 210), // bullet
		dot(25, 275), word("eggs", 50, 260), // bullet
		line(20, 330, 400, 330), line(20, 380, 400, 380), line(20, 430, 400, 430), line(20, 330, 20, 430), line(200, 330, 200, 430), line(400, 330, 400, 430),
		word("A", 40, 340, 30), word("B", 220, 340, 30), word("1", 40, 390, 30), word("2", 220, 390, 30),
		line(20, 500, 400, 500), // separator
		word("end", 20, 540),
	];
	const md = await inkToMarkdown(strokes, rec);
	assert.equal(md, "## Title\n\none two\nthree\n\n- milk\n- eggs\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n---\n\nend");
});


// ---------- layout: the integrated reader (lines, lists, tables, placeholders) ----------

const L = await (async () => {
	const file = out.replace("core.mjs", "layout-all.mjs");
	await esbuild.build({
		stdin: {
			contents: `export * from "./src/ocr/layout"; export * from "./src/ocr/placeholders"; export * from "./src/ocr/ink"; export { listDepths, listStart } from "./src/ocr/structure";`,
			resolveDir: process.cwd(),
			loader: "ts",
		},
		bundle: true,
		format: "esm",
		platform: "node",
		outfile: file,
		logLevel: "silent",
	});
	return import(file);
})();

const P = (color, pts, size = 3) => ({ tool: "pen", color, size, points: pts.map(([x, y]) => [x, y, 0.5]) });
// Fake reader: strokes whose color starts with "~" are parts of letters or marks and are skipped;
// a run made of nothing else reads as JUNK. Confidence comes from CONF (0.99 otherwise).
const CONF = { ZIG: 0.3, minimum: 0.95 };
const fake = async (strokes) => {
	const words = strokes
		.filter((s) => !s.color.startsWith("~"))
		.sort((a, b) => a.points[0][0] - b.points[0][0])
		.map((s) => ({ text: s.color, conf: CONF[s.color] ?? 0.99 }));
	if (!words.length) return { text: "JUNK", words: [{ text: "JUNK", conf: 0.99 }], conf: 0.99 };
	return { text: words.map((w) => w.text).join(" "), words, conf: words.reduce((a, w) => a + w.conf, 0) / words.length };
};
// Letters are 12 tall with the baseline at b. A printed word is one small stroke per letter (the
// first carries the word's text); a joined-up word is one wave across the x-height.
const letters = (text, x, b, n = 4) => Array.from({ length: n }, (_, i) => P(i ? "~l" : text, [[x + 11 * i, b], [x + 11 * i + 4, b - 12], [x + 11 * i + 8, b]]));
const joined = (text, x, b, w = 60) => P(text, Array.from({ length: 13 }, (_, i) => [x + (w * i) / 12, b - 6 + 6 * Math.sin((i * Math.PI) / 2)]));
const zigzag = (color, x, b, w = 66) => P(color, Array.from({ length: 12 }, (_, i) => [x + (w * i) / 11, i % 2 ? b : b - 12]));
const hline = (x0, y0, x1, y1 = y0, color = "~rule") => P(color, Array.from({ length: 21 }, (_, i) => [x0 + ((x1 - x0) * i) / 20, y0 + ((y1 - y0) * i) / 20]));
const wave = (x0, y, x1, amp = 3) => P("~wave", Array.from({ length: 120 }, (_, i) => [x0 + ((x1 - x0) * i) / 119, y + amp * Math.sin(i / 3)]));
const ring = (cx, cy, r, color = "~ring", turns = 1.1) => P(color, Array.from({ length: 40 }, (_, i) => [cx + r * Math.cos((2 * Math.PI * turns * i) / 39), cy + 0.6 * r * Math.sin((2 * Math.PI * turns * i) / 39)]));
const circle = (cx, cy, r, color = "~ring") => P(color, Array.from({ length: 30 }, (_, i) => [cx + r * Math.cos((2 * Math.PI * i) / 28), cy + r * Math.sin((2 * Math.PI * i) / 28)]));
const box = (x, y, w, h, color = "~box") => P(color, [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y + 2]]);
const B = (row) => 50 * row + 43; // baseline just above ruled line `row`

test("layout: tails and dots stay on their line, blank ruled lines, nesting, drawings", async () => {
	const tail = (x, b) => P("~tail", Array.from({ length: 7 }, (_, i) => [x, b + 2 * i])); // a g/y tail hanging below the baseline
	const idot = (x, b) => P("~dot", [[x, b - 20], [x + 1, b - 19]]);
	const dash = (x, b) => P("~dash", Array.from({ length: 5 }, (_, i) => [x + 3 * i, b - 6]), 5); // thick pen
	const page = [
		joined("Day", 20, B(0)), tail(70, B(0)), idot(110, B(0)), joined("done", 100, B(0)),
		joined("next", 20, B(1)),
		joined("later", 20, B(3)), // a blank ruled line above: new paragraph
		joined("last", 20, B(5)),
		dash(25, B(7)), joined("top", 60, B(7)),
		dash(67, B(8)), joined("sub", 102, B(8)), // indented one step: nested
		dash(25, B(9)), joined("again", 60, B(9)),
		box(100, 520, 200, 120), circle(140, 560, 7), circle(180, 560, 7), joined("label", 150, 600), // a sketch with a label in it
		joined("end", 20, B(14)),
	];
	assert.equal(await L.inkToMarkdown(page, fake, { ruledPitch: 50 }), "Day done\nnext\n\nlater\n\nlast\n\n- top\n  - sub\n- again\n\n*[drawing]*\n\nend");
	// Free layout (no ruling): paragraphs come from spacing well past the tightest line pitch.
	const free = [joined("one", 20, 40), joined("two", 20, 85), joined("three", 20, 190), joined("four", 20, 232)];
	assert.equal(await L.inkToMarkdown(free, fake), "one\ntwo\n\nthree\nfour");
});

test("layout: nested lists, check boxes, numbering, paragraphs", async () => {
	const word = (text, x, y, w = 60, h = 30) => P(text, [[x, y + h], [x + w / 3, y], [x + (2 * w) / 3, y + h], [x + w, y + h / 2]]);
	const dash = (x, y) => P("DASH", [[x, y], [x + 10, y + 1], [x + 20, y]]);
	const dot = (x, y) => P("DOT", [[x, y], [x + 3, y + 2]]);
	const sq = (x, y, s = 26) => P("BOX", [[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]);
	const tick = (x, y) => P("TICK", [[x + 5, y + 13], [x + 10, y + 20], [x + 30, y - 5]]);
	const o = (x, y, r = 6) => P("RING", Array.from({ length: 17 }, (_, i) => [x + r * Math.cos((i * Math.PI) / 8), y + r * Math.sin((i * Math.PI) / 8)]));
	// This reader prints every stroke it is given, so a mark left in the text shows up.
	const rec = async (strokes) => {
		const text = [...strokes].sort((a, b) => a.points[0][0] - b.points[0][0]).map((s) => s.color).join(" ");
		return { text, words: [], conf: 0.99 };
	};
	const strokes = [
		dash(20, 25), word("buffers", 60, 10),
		dash(70, 85), word("TE", 110, 70), // indented: one level down
		dash(120, 145), word("pH8", 160, 130), // two levels down
		o(26, 205), word("enzymes", 60, 190), // back to the top level, small circle bullet
		sq(20, 312), word("order", 60, 310), // blank line before: a new block
		sq(20, 372), tick(20, 372), word("tips", 60, 370),
		word("1.", 20, 490, 20), word("thaw", 60, 490),
		word("Z.", 20, 550, 20), word("mix", 60, 550), // misread number inside a numbered list
		word("3.", 20, 610, 20), word("spin", 60, 610),
		word("3", 20, 670, 20), word("mL", 60, 670), word("left", 140, 670), // a quantity under a list, not item 4
		word("-20C", 20, 790), word("freezer", 100, 790), // a minus sign, not a bullet
		word("full", 20, 850),
		dot(25, 960), word("eggs", 50, 960), // dot high enough to be clustered on its own line
		dot(25, 1035), word("milk", 50, 1020),
	];
	assert.equal(
		await L.inkToMarkdown(strokes, rec),
		["- buffers\n  - TE\n    - pH8\n- enzymes", "- [ ] order\n- [x] tips", "1. thaw\n2. mix\n3. spin", "3 mL left", "-20C freezer\nfull", "- eggs\n- milk"].join("\n\n")
	);
	assert.deepEqual(L.listDepths([20, 62, 64, 104, 18, 60], 12), [0, 1, 1, 2, 0, 1]);
});

test("scribble shapes: zigzags and cross-outs, not letters or flat waves", () => {
	const ink = (s) => L.item(s);
	const h = 12;
	assert.equal(L.isZigzag(ink(letters("m", 0, 20, 1)[0]), h), false);
	assert.equal(L.isZigzag(ink(zigzag("x", 0, 20)), h), true);
	assert.equal(L.isZigzag(ink(wave(0, 20, 200)), h), false); // a wavy underline is a rule
	assert.equal(L.isFlatLine(wave(0, 20, 200).points ? wave(0, 20, 200) : null, h), true);
	const passes = P("X", Array.from({ length: 6 }, (_, i) => [i % 2 ? 100 : 0, 10 + 3 * i]));
	assert.equal(L.isCrossOut(ink(passes), h), true);
	assert.equal(L.isCrossOut(ink(zigzag("x", 0, 20)), h), false);
});

test("layout: [?] for a scribble in print, struck-out words and unreadable ink; joined-up words are kept", async () => {
	const print = [
		...letters("Yield", 20, B(0), 5), zigzag("ZIG", 95, B(0)), ...letters("low", 175, B(0), 3), // a scribble between words
		...letters("use", 20, B(1), 3), ...letters("the", 70, B(1), 3), ...letters("sample", 120, B(1), 6), hline(115, B(1) - 6, 190, B(1) - 6, "~strike"), ...letters("buffer", 205, B(1), 6), // struck out
		...letters("add", 20, B(2), 3), P("~blob", [[80, B(2) - 10], [92, B(2) - 2], [84, B(2)], [80, B(2) - 10]]), // ink the reader finds nothing in
	];
	const md = await L.inkToMarkdown(print, async (s) => (s.length === 1 && s[0].color === "~blob" ? { text: "", words: [], conf: 0 } : fake(s)), { ruledPitch: 50 });
	assert.equal(md, "Yield [?] low\nuse the [?] buffer\nadd");
	const alone = await L.inkToMarkdown([P("~blob", [[20, 30], [40, 10], [50, 30], [20, 30]])], async () => ({ text: "", words: [], conf: 0 }));
	assert.equal(alone, "[?]"); // nothing read, but ink is never dropped
	// Joined-up writing: a word shaped like a zigzag (minimum) is read, never [?].
	const cursive = [joined("the", 20, B(0), 40), zigzag("minimum", 70, B(0)), joined("dose", 150, B(0)), joined("was", 20, B(1)), joined("even", 90, B(1))];
	assert.equal(await L.inkToMarkdown(cursive, fake, { ruledPitch: 50 }), "the minimum dose\nwas even");
});

test("layout: a circled word stays in its sentence, a boxed note is its own paragraph", async () => {
	const strokes = [
		...letters("the", 20, B(0), 3), ...letters("wash", 70, B(0), 4), ring(160, B(0) - 6, 28), ...letters("cloudy", 140, B(0), 2), ...letters("so", 200, B(0), 2),
		...letters("Do", 40, B(2), 2), ...letters("not", 75, B(2), 3), ...letters("refreeze", 120, B(2), 6),
		...letters("H37Rv", 40, B(3), 5),
		box(25, 2 * 50 + 6, 230, 2 * 50 - 2), // one stroke around two lines
		...letters("Plates", 20, B(5), 6),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake, { ruledPitch: 50 }), "the wash cloudy so\n\nDo not refreeze\nH37Rv\n\nPlates");
});

test("layout: wavy rules and underlines, a big title, margin marks", async () => {
	const strokes = [
		...letters("Primers", 20, B(0), 6), wave(15, B(0) + 7, 95, 2), // wavy underline: heading
		...letters("katG", 20, B(1), 4),
		wave(20, 2 * 50 + 25, 400, 4), // wavy separator
		...letters("batch", 90, B(3), 5), hline(10, B(3) - 6, 60, B(3) - 6, "~shaft"), hline(50, B(3) - 11, 60, B(3) - 6, "~head"), hline(50, B(3) - 1, 60, B(3) - 6, "~head"), // arrow in the margin
	];
	assert.equal(await L.inkToMarkdown(strokes, fake, { ruledPitch: 50 }), "## Primers\n\nkatG\n\n---\n\nbatch");
});

test("layout: a sketch becomes one *[drawing]* block; text beside it comes after, a caption stays text", async () => {
	const wells = [0, 1].flatMap((i) => [0, 1, 2, 3].map((j) => circle(110 + 60 * j, 130 + 60 * i, 12)));
	const strokes = [
		...letters("Plate", 20, 40, 5),
		box(60, 80, 300, 170), ...wells, // a plate with wells
		...letters("rows", 400, 170, 4), ...letters("controls", 400, 210, 6), // written beside it, lower down
		...letters("then", 20, 330, 4),
		...[0, 1, 2, 3].map((j) => circle(100 + 50 * j, 420, 14)), ...[0, 1, 2, 3].map((j) => circle(100 + 50 * j, 470, 14)), // wells with no outline
		...letters("caption", 60, 515, 7), // just under them
	];
	const md = await L.inkToMarkdown(strokes, fake);
	assert.equal(md, "Plate\n\n*[drawing]*\n\nrows\ncontrols\n\nthen\n\n*[drawing]*\n\ncaption");
});

test("layout: a box of four lines frames a note (text) or a sketch (drawing), never a table", async () => {
	const frame = (x, y, w, h) => [hline(x, y, x + w, y), hline(x, y + h, x + w, y + h), hline(x, y, x, y + h), hline(x + w, y, x + w, y + h)];
	const md = await L.inkToMarkdown([...frame(20, 10, 300, 100), ...letters("note", 60, 60, 4), ...frame(20, 200, 300, 100)], fake);
	assert.equal(md, "note\n\n*[drawing]*");
});

// ---------- sketches, outlines and strikes ----------

// A joined-up word that winds once around its own middle (o, d, a bowls and a y tail) with
// letters running through the middle, like "today": not a loop around anything.
const loopWord = (text, x, b, w = 60) => {
	const pts = [];
	for (let i = 0; i <= 48; i++) {
		const t = (2 * Math.PI * i) / 48;
		pts.push([x + w / 2 - (w / 2) * Math.cos(t), b - 7 + 9 * Math.sin(t)]); // round the word's box
		if (i % 12 === 6) for (let k = 1; k <= 4; k++) pts.push([x + w / 2 - (w / 2) * Math.cos(t) + 2 * k, b - 7 + 9 * Math.sin(t) - (9 * k) / 2]); // a letter down through the middle
	}
	return P(text, pts);
};
// A quadratic curve from a to e bulging toward c, with a two-stroke head at e (an arrow over notes).
const curvedArrow = (a, c, e, head = true) => {
	const pts = Array.from({ length: 41 }, (_, i) => {
		const t = i / 40;
		return [(1 - t) ** 2 * a[0] + 2 * (1 - t) * t * c[0] + t * t * e[0], (1 - t) ** 2 * a[1] + 2 * (1 - t) * t * c[1] + t * t * e[1]];
	});
	const ang = Math.atan2(e[1] - pts[37][1], e[0] - pts[37][0]);
	const heads = [-1, 1].map((s) => P("~head", [[e[0] - 10 * Math.cos(ang + s * 0.5), e[1] - 10 * Math.sin(ang + s * 0.5)], e]));
	return [P("~arrow", pts), ...(head ? heads : [])];
};

test("sketches: a loop must be hollow; a joined-up word winding round its own t bar is text", async () => {
	assert.equal(L.isClosedLoop(L.item(circle(100, 100, 30)), 12), true);
	assert.equal(L.isHollow(circle(100, 100, 30)), true);
	const word = loopWord("today", 100, B(0));
	assert.equal(L.isHollow(word), false);
	assert.equal(L.isClosedLoop(L.item(word), 12), false);
	const page = [...letters("logged", 20, B(0), 6), word, hline(125, B(0) - 9, 135, B(0) - 9, "~tbar"), ...letters("for", 180, B(0), 3), ...letters("next", 20, B(1), 4)];
	assert.equal(await L.inkToMarkdown(page, fake, { ruledPitch: 50 }), "logged today for\nnext");
});

test("sketches: a big loop with small marks inside (colonies, rods) is a drawing, a circled number stays", async () => {
	const colonies = [[0, 0], [25, 10], [-20, 15], [10, -30], [-30, -20], [35, -15], [-5, 35], [20, 30]].map(([dx, dy], i) => circle(200 + dx, 180 + dy, 4, i % 2 ? "08" : "0"));
	const dish = [...letters("Dish", 20, 60, 4), circle(200, 180, 80), ...colonies, ...letters("later", 20, 320, 5)];
	assert.equal(await L.inkToMarkdown(dish, fake), "Dish\n\n*[drawing]*\n\nlater");
	const rods = [[0, 0], [25, 10], [-20, 15], [10, -30], [-30, -20], [35, -15], [-5, 35], [20, 30]].map(([dx, dy], i) => hline(195 + dx, 178 + dy + (i % 3), 203 + dx, 182 + dy - (i % 3), i % 2 ? "Is" : "1"));
	assert.equal(await L.inkToMarkdown([...letters("Smear", 20, 60, 5), circle(200, 180, 80), ...rods, ...letters("later", 20, 320, 5)], fake), "Smear\n\n*[drawing]*\n\nlater");
	// A loop drawn tight around a number in a sentence is wide enough to start a sketch, but holds writing.
	const ct = [...letters("Ct", 20, B(0), 2), ...letters("24.3", 70, B(0), 4), ring(90, B(0) - 6, 34, "~loop"), ...letters("for", 140, B(0), 3)];
	assert.equal(await L.inkToMarkdown(ct, fake, { ruledPitch: 50 }), "Ct 24.3 for");
});

test("sketches: a circled character in a sentence is kept and its loop dropped; a check box is not one", async () => {
	const char = (text, x, b) => P(text, [[x, b], [x + 2, b - 12], [x + 8, b - 9], [x + 3, b - 6], [x + 9, b]]);
	const line = [...letters("INH", 20, B(0), 3), circle(77, B(0) - 6, 13, "@"), char("R", 73, B(0)), ...letters("today", 105, B(0), 5)];
	assert.equal(await L.inkToMarkdown(line, fake, { ruledPitch: 50 }), "INH R today");
	// The bowl of a big Q with a piece of its tail inside is no circled character.
	const q = [...letters("Weekly", 20, B(0), 6), circle(110, B(0) - 12, 13, "Q"), P("l", [[110, B(0) - 22], [112, B(0) - 19]]), ...letters("C", 130, B(0), 1)];
	assert.match(await L.inkToMarkdown(q, fake, { ruledPitch: 50 }), /^Weekly .*Q/);
});

test("sketches: a strike runs across whole words; one bar across two t's or a run-on t bar is no strike", () => {
	const h = 12, b = 40;
	const word = (x, n) => Array.from({ length: n }, (_, i) => L.item(P("~l", [[x + 11 * i, b], [x + 11 * i + 4, b - 12], [x + 11 * i + 8, b]])));
	const bar = (x0, x1) => L.item(hline(x0, b - 6, x1, b - 6, "~bar"));
	const settle = word(20, 6); // s e t t l e: the t's are letters 3 and 4
	const tt = bar(40, 66);
	assert.equal(L.struckBy(tt, [...settle, tt], [b - 12, b], h), null);
	const struck = word(20, 4), strike = bar(16, 64), after = word(90, 3);
	assert.deepEqual(L.struckBy(strike, [...struck, strike, ...after], [b - 12, b], h), struck);
});

test("sketches: a curved arrow over notes is a mark: dropped, the words under it kept", async () => {
	const notes = [...letters("positive", 20, B(0), 8), ...letters("smear", 20, B(2), 5), ...letters("send", 20, B(4), 4), ...letters("today", 70, B(4), 5)];
	const arrow = curvedArrow([115, B(0) - 6], [260, B(2)], [130, B(4) - 6]);
	const arrows = L.findArrows([...notes, ...arrow].map(L.item), 12);
	assert.equal(arrows.length, 1);
	assert.equal(arrows[0].length, 3); // shaft and both head strokes
	assert.equal(await L.inkToMarkdown([...notes, ...arrow], fake, { ruledPitch: 50 }), "positive\n\nsmear\n\nsend today");
	// Plot axes have a corner, a flask outline too: those are sketches, never arrows.
	const axes = P("~axes", [[300, 40], [300, 200], [560, 200]]);
	assert.equal(L.findArrows([axes].map(L.item), 12).length, 0);
});

test("sketches: a big title's round capital is a letter, not a sketch", async () => {
	// Big letters, each with small pieces (dots, bars, joins), as print has: they pull the letter size measured around the O down.
	const piece = (x, y) => P("~dot", [[x, y], [x + 4, y + 4]]);
	const big = (text, x, b, n) => Array.from({ length: n }, (_, i) => [P(i ? "~l" : text, [[x + 22 * i, b], [x + 22 * i + 8, b - 24], [x + 22 * i + 16, b]]), piece(x + 22 * i + 4, b - 14), piece(x + 22 * i + 12, b - 8)]).flat();
	const title = [circle(40, 62, 20, "O"), ...big("rganism", 66, 82, 7)];
	const body = [...letters("moved", 20, 150, 5), ...letters("forty", 90, 150, 5), ...letters("tubes", 20, 190, 5)];
	assert.ok(!(await L.inkToMarkdown([...title, ...body], fake)).includes("drawing"));
});

test("sketches: text beside a tall drawing never moves past a table", async () => {
	const T = (x0, y0, x1, y1) => hline(x0, y0, x1, y1);
	const cell = (text, x, y) => P(text, [[x, y + 15], [x + 12, y], [x + 25, y + 15], [x + 38, y + 30], [x + 50, y + 15]]);
	const strokes = [
		...letters("bullets", 20, B(0), 6), ...letters("more", 20, B(1), 4),
		T(20, 150, 320, 150), T(20, 200, 320, 200), T(20, 250, 320, 250), T(20, 150, 20, 250), T(170, 150, 170, 250), T(320, 150, 320, 250),
		cell("A", 40, 160), cell("1", 190, 160), cell("B", 40, 210), cell("2", 190, 210),
		...letters("closing", 20, B(6), 7),
		P("~axes", [[600, 60], [600, 380], [780, 380]]), P("~curve", Array.from({ length: 31 }, (_, i) => [605 + i * 5.5, 370 - 280 / (1 + Math.exp(-(i - 15) / 3))])),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake, { ruledPitch: 50 }), "bullets\nmore\n\n*[drawing]*\n\n| A | 1 |\n| --- | --- |\n| B | 2 |\n\nclosing");
});

// ---------- tables ----------

// A "word" is one stroke whose color carries its text. A "path" is one straight-sided stroke through
// several points (a box or zigzag drawn without lifting the pen); TL is a single straight line.
// (its median point is mid-height, like a real word's)
const TW = (text, x, y, w = 50, h = 30) => ({ tool: "pen", color: text, size: 3, points: [[x, y + h / 2, 0.5], [x + w / 4, y, 0.5], [x + w / 2, y + h / 2, 0.5], [x + (3 * w) / 4, y + h, 0.5], [x + w, y + h / 2, 0.5]] });
const path = (...pts) => ({
	tool: "pen",
	color: "~RULE",
	size: 3,
	points: pts
		.slice(1)
		.flatMap(([x1, y1], k) => {
			const [x0, y0] = pts[k];
			return Array.from({ length: 20 }, (_, i) => [x0 + ((x1 - x0) * i) / 20, y0 + ((y1 - y0) * i) / 20, 0.5]);
		})
		.concat([[...pts[pts.length - 1], 0.5]]),
});
const TL = (x0, y0, x1, y1) => path([x0, y0], [x1, y1]);
const cells3 = (y0, rows) => rows.flatMap((r, i) => r.map((t, j) => TW(t, 40 + 150 * j, y0 + 50 * i)));

test("tables: inner lines only, text just above and below stays out", async () => {
	const strokes = [
		TW("above", 20, 10),
		TL(20, 95, 470, 95), TL(20, 145, 470, 145), // header line, row line
		TL(170, 55, 170, 190), TL(320, 55, 320, 190), // column lines
		...cells3(60, [["A", "B", "C"], ["1", "2", "3"], ["4", "5", "6"]]),
		TW("below", 20, 205),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake), "above\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n\nbelow");
});

test("tables: header line plus column lines, rows from the text lines", async () => {
	const strokes = [TL(20, 95, 470, 95), TL(170, 50, 170, 250), TL(320, 50, 320, 250), ...cells3(60, [["A", "B", "C"], ["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"]])];
	assert.equal(await L.inkToMarkdown(strokes, fake), "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |");
});

test("tables: border as one box stroke, row lines as one zigzag, lines that stop short", async () => {
	const strokes = [
		path([20, 50], [470, 50], [470, 200], [20, 200], [20, 52]), // box
		path([28, 98], [462, 98], [462, 146], [28, 146]), // zigzag: header line, down, row line back
		TL(170, 72, 170, 178), TL(320, 50, 320, 200), // a column line stopping well short of both borders
		...cells3(60, [["A", "B", "C"], ["1", "2", "3"], ["4", "5", "6"]]),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake), "| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |");
});

test("tables: a slanted table, a two-line cell, an empty cell", async () => {
	const rot = (s) => ({ ...s, points: s.points.map(([x, y, p]) => [x + (y - 50) * 0.07, y - (x - 20) * 0.07, p]) });
	const strokes = [
		TL(20, 50, 470, 50), TL(20, 100, 470, 100), TL(20, 200, 470, 200), TL(20, 250, 470, 250),
		TL(20, 50, 20, 250), TL(170, 50, 170, 250), TL(320, 50, 320, 250), TL(470, 50, 470, 250),
		...cells3(60, [["A", "B", "C"]]), TW("x", 40, 110), TW("y", 40, 160), TW("2", 190, 135), ...cells3(210, [["4", "5", "6"]]),
	].map(rot);
	assert.equal(await L.inkToMarkdown(strokes, fake), "| A | B | C |\n| --- | --- | --- |\n| x y | 2 |  |\n| 4 | 5 | 6 |");
});

test("tables: boxes with arrows and plot axes are not tables", async () => {
	const strokes = [
		path([20, 50], [120, 50], [120, 110], [20, 110], [20, 52]), TW("box", 40, 65), TL(125, 80, 200, 80), // box and arrow
		path([300, 40], [300, 200], [560, 200]), TW("OD", 250, 100), TW("time", 400, 210), TW("curve", 350, 120), // plot axes
	];
	assert.ok(!(await L.inkToMarkdown(strokes, fake)).includes("|"));
});

test("tables: a numbers column fixes look-alike letters", async () => {
	const strokes = [
		TL(20, 95, 320, 95), TL(170, 50, 170, 300),
		TW("Item", 40, 60), TW("Ct", 190, 60), TW("a", 40, 110), TW("23.4", 190, 110), TW("b", 40, 160), TW("17", 190, 160),
		TW("c", 40, 210), TW("sa.0", 190, 210), TW("d", 40, 260), TW("1.5", 190, 260),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake), "| Item | Ct |\n| --- | --- |\n| a | 23.4 |\n| b | 17 |\n| c | 59.0 |\n| d | 1.5 |");
});

// A reader that also says where it put each character: a stroke's text spread evenly over its width.
// `read(text, row)` may change what a stroke reads as, alone or in a row reading of several strokes
// ({ text, p }); a text starting with "+" runs on from the word before with no space read.
const placedReader = (read = (t) => ({ text: t, p: 0.99 }), log = []) => async (strokes, opts) => {
	log.push({ n: strokes.length, opts });
	const ws = strokes.filter((s) => !s.color.startsWith("~")).sort((a, b) => a.points[0][0] - b.points[0][0]);
	const chars = [], words = [];
	for (const s of ws) {
		const xs = s.points.map((q) => q[0]);
		const x0 = Math.min(...xs), x1 = Math.max(...xs);
		let { text, p } = read(s.color, ws.length > 1);
		const runOn = text.startsWith("+") && words.length;
		if (text.startsWith("+")) text = text.slice(1);
		if (!text) continue;
		if (chars.length && !runOn) chars.push({ c: " ", p: 1, x0: chars[chars.length - 1].x1, x1: x0 });
		[...text].forEach((c, i) => chars.push({ c, p, x0: x0 + ((x1 - x0) * i) / text.length, x1: x0 + ((x1 - x0) * (i + 1)) / text.length }));
		if (runOn) (words[words.length - 1].text += text), (words[words.length - 1].conf = Math.min(words[words.length - 1].conf, p));
		else words.push({ text, conf: p });
	}
	return { text: words.map((w) => w.text).join(" "), words, conf: 0.9, chars };
};

test("tables: each row line is read once, told where its cells meet, and handed back to the cells by position", async () => {
	const strokes = [
		TL(20, 95, 470, 95), TL(20, 145, 470, 145), TL(170, 55, 170, 190), TL(320, 55, 320, 190),
		...cells3(60, [["Drug", "MIC", "Call"], ["INH", "0.1", "S"], ["RIF", "1", "R"]]),
	];
	const log = [];
	assert.equal(await L.inkToMarkdown(strokes, placedReader(undefined, log)), "| Drug | MIC | Call |\n| --- | --- | --- |\n| INH | 0.1 | S |\n| RIF | 1 | R |");
	assert.equal(log.length, 3); // one read per row, none per cell
	for (const { n, opts } of log) {
		assert.equal(n, 3);
		assert.equal(opts.cell, true);
		assert.equal(opts.breaks.length, 2);
		assert.ok(opts.breaks[0] > 0 && opts.breaks[0] < opts.breaks[1] && opts.breaks[1] < 1);
	}
	// The reader ran a value into the word before it (no space read across a wide gap): split by position.
	const runOn = placedReader((t, row) => ({ text: row && /^\d/.test(t) ? `+${t}` : t, p: 0.99 }));
	assert.equal(await L.inkToMarkdown(strokes, runOn), "| Drug | MIC | Call |\n| --- | --- | --- |\n| INH | 0.1 | S |\n| RIF | 1 | R |");
});

test("tables: a cell is read on its own when the row reading dropped a letter, or holds an unsure number; a dash is not read", async () => {
	const strokes = [
		TL(20, 50, 320, 50), TL(20, 100, 320, 100), TL(20, 150, 320, 150), TL(20, 200, 320, 200), TL(20, 250, 320, 250), TL(20, 50, 20, 250), TL(160, 50, 160, 250), TL(320, 50, 320, 250),
		...letters("Well", 40, 80, 4), ...letters("Ct", 190, 80, 2), ...letters("C7", 40, 130, 2), ...letters("28.61", 190, 130, 4),
		...letters("B5", 40, 180, 2), ...letters("31.8", 190, 180, 3),
		...letters("NTC", 40, 230, 3), P("~dash", [[190, 224], [198, 224.5]], 6), // fat pen, small writing: inked nearly as tall as a dot
	];
	const log = [];
	// In the row the reader is unsure of 28.61 (reads 28.67) and drops the 1 of 31.8; alone it reads both surely.
	const rec = placedReader((t, row) => (row && t === "28.61" ? { text: "28.67", p: 0.5 } : row && t === "31.8" ? { text: "3.8", p: 0.97 } : { text: t, p: 0.95 }), log);
	assert.equal(await L.inkToMarkdown(strokes, rec), "| Well | Ct |\n| --- | --- |\n| C7 | 28.61 |\n| B5 | 31.8 |\n| NTC | - |");
	assert.ok(log.length && log.every((l) => l.opts?.cell === true)); // every read of a table row or cell says so
	assert.equal(log.length, 6); // four rows, and two cells checked on their own
});

test("tables: a cell that breaks its column's kind (a call read as a digit, an ID read as letters) is read again on its own", async () => {
	const strokes = [
		TL(20, 95, 470, 95), TL(170, 50, 170, 300), TL(320, 50, 320, 300),
		...cells3(60, [["Sample", "Ct", "Call"], ["S1", "23.4", "R"], ["S2", "31.0", "S"], ["S3", "28.1", "R"], ["S14", "19.9", "R"]]),
	];
	// In the row the reader takes a call after a number for a digit, and one ID for letters.
	const rec = placedReader((t, row) => ({ text: row && t === "S" ? "5" : row && t === "S14" ? "sia" : t, p: 0.9 }));
	assert.equal(await L.inkToMarkdown(strokes, rec), "| Sample | Ct | Call |\n| --- | --- | --- |\n| S1 | 23.4 | R |\n| S2 | 31.0 | S |\n| S3 | 28.1 | R |\n| S14 | 19.9 | R |");
});

const Tb = await (async () => {
	const file = out.replace("core.mjs", "tables.mjs");
	await esbuild.build({ stdin: { contents: `export * from "./src/ocr/tables"; export { restorePoint } from "./src/ocr/layout"; export { item } from "./src/ocr/ink";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, format: "esm", platform: "node", outfile: file, logLevel: "silent" });
	return import(file);
})();

test("tables: a row reading's characters go to the cell they lie on; a word run across cells is split only where it is two", () => {
	// Characters of a reading: a word's letters spread over [x0, x1]; a space between words.
	const reading = (...ws) => {
		const chars = [];
		for (const [text, x0, x1, p = 0.9] of ws) {
			if (chars.length && !text.startsWith("+")) chars.push({ c: " ", p: 1, x0: chars[chars.length - 1].x1, x1: x0 });
			const t = text.replace(/^\+/, "");
			[...t].forEach((c, i) => chars.push({ c, p, x0: x0 + ((x1 - x0) * i) / t.length, x1: x0 + ((x1 - x0) * (i + 1)) / t.length }));
		}
		const words = chars.map((c) => c.c).join("").split(" ").map((text) => ({ text, conf: 0.9 }));
		return { words, chars };
	};
	const texts = (r, ink, h = 20) => Tb.cellsOfRow(r, ink, h).map((c) => c && c.text);
	assert.deepEqual(texts(reading(["Drug", 10, 60], ["MIC", 150, 190]), [[[10, 60]], [[148, 192]]]), ["Drug", "MIC"]);
	// No space read across wide gaps: the cells' ink stands a word space apart.
	const merged = reading(["PO1", 10, 40], ["+R", 150, 160], ["+S", 300, 310]);
	assert.deepEqual(texts(merged, [[[10, 40]], [[148, 162]], [[298, 312]]]), ["PO1", "R", "S"]);
	assert.ok(Tb.cellsOfRow(merged, [[[10, 40]], [[148, 162]], [[298, 312]]], 20).every((c) => c.split));
	// A value written right after an ID that ran over the column line: its cell would be empty, so it is split off.
	assert.deepEqual(texts(reading(["KZN-204", 10, 120], ["+4", 128, 138]), [[[10, 122]], [[127, 140]]]), ["KZN-204", "4"]);
	// The ID's last letter was put in the next cell, which has its own value: the ID stays whole.
	assert.deepEqual(texts(reading(["WC-4412", 10, 140], ["+7", 142, 152], ["8", 175, 185]), [[[10, 141]], [[142, 153], [174, 186]]]), ["WC-44127", "8"]);
	// A dash the reader saw between cells is dropped; a word the correction joined goes whole.
	assert.deepEqual(texts(reading(["A1", 10, 40], ["—", 95, 105], ["2", 150, 160]), [[[10, 40]], [[150, 160]]]), ["A1", "2"]);
	const joined = { ...reading(["w", 10, 20], ["as", 26, 50]), words: [{ text: "was", conf: 0.8 }] };
	assert.deepEqual(texts(joined, [[[10, 50]], [[150, 160]]]), ["was", ""]);
	// A word split across cells whose correction changed its length cannot be placed: read those cells alone.
	const changed = { ...reading(["AB", 10, 20], ["+C", 150, 160]), words: [{ text: "ABCD", conf: 0.8 }] };
	assert.deepEqual(texts(changed, [[[10, 20]], [[150, 160]]]), [null, null]);
	// No positions at all: every cell is read alone.
	assert.deepEqual(texts({ words: [{ text: "x", conf: 1 }], chars: [] }, [[[0, 1]]]), [null]);
});

test("tables: a decimal point the reader missed is put back from a dot at the foot of the digits, between two of them", () => {
	const S = (pts) => Tb.item({ tool: "pen", color: "k", size: 2, points: pts.map(([x, y]) => [x, y, 0.5]) });
	const digit = (x) => S([[x, 100], [x + 8, 80], [x + 8, 100]]);
	const point = (x, y = 99) => S([[x, y], [x + 1, y + 0.5]]);
	const xs = [104, 116, 132, 144];
	assert.equal(Tb.restorePoint("2250", xs, [digit(100), digit(112), point(124), digit(128), digit(140)], 20), "22.50");
	assert.equal(Tb.restorePoint("2250", xs, [digit(100), digit(112), digit(128), digit(140)], 20), "2250"); // no dot
	assert.equal(Tb.restorePoint("2250", xs, [digit(100), digit(112), point(119), digit(128), digit(140)], 20), "2250"); // a piece of a digit
	assert.equal(Tb.restorePoint("2250", xs, [digit(100), digit(112), point(124, 82), digit(128), digit(140)], 20), "2250"); // up high: no point
	assert.equal(Tb.restorePoint("22.50", [...xs, 150], [digit(100), digit(112), point(124), digit(128), digit(140)], 20), "22.50"); // already read
});

test("layout: a decimal at the start of a line is not a numbered item", async () => {
	const out2 = out.replace("core.mjs", "layout2.mjs");
	await esbuild.build({ entryPoints: ["src/ocr/layout.ts"], bundle: true, format: "esm", platform: "node", outfile: out2, logLevel: "silent" });
	const { inkToMarkdown } = await import(out2);
	const stroke = { tool: "pen", color: "x", size: 3, points: [[20, 40, 0.5], [60, 10, 0.5], [100, 40, 0.5]] };
	const rec = async () => ({ text: "1.5 mL into each tube", words: [], conf: 0.9 });
	assert.equal(await inkToMarkdown([stroke], rec), "1.5 mL into each tube");
});

// ---------- layout: sloped pages, look-alike boxes, underlines, titles, stray dots, tables ----------

test("deskew: lines sloping 4 degrees stay apart; a level page is left as it is", async () => {
	const slope = Math.tan((4 * Math.PI) / 180);
	const page = [];
	const want = [];
	for (let k = 0; k < 4; k++) {
		const words = [];
		for (let j = 0; j < 5; j++) {
			const x = 20 + 110 * j, text = `w${k}${j}`;
			page.push(joined(text, x, 40 + 45 * k + slope * x, 90));
			words.push(text);
		}
		want.push(words.join(" "));
	}
	assert.ok(Math.abs(L.pageTilt(page.map(L.item), 12) - (4 * Math.PI) / 180) < 0.01);
	assert.equal(await L.inkToMarkdown(page, fake), want.join("\n"));
	const level = page.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [x, y - slope * x, p]) }));
	assert.equal(L.pageTilt(level.map(L.item), 12), 0);
	assert.equal(L.deskew(level), level);
});

test("layout: two characters side by side that trace a square are not a check box; corner strokes are", async () => {
	// Reader that prints every stroke it is given, so strokes taken as a box disappear.
	const rec = async (strokes) => ({ text: [...strokes].sort((a, b) => a.points[0][0] - b.points[0][0]).map((s) => s.color).join(" "), words: [], conf: 0.99 });
	const halves = [P("D", [[34, 10], [20, 10], [20, 30], [34, 30]]), P("3", [[36, 10], [48, 10], [48, 30], [36, 30]])]; // "[" and "]" meeting in the middle
	const corners = [P("~a", [[20, 84], [32, 84], [32, 96]]), P("~b", [[20, 84], [20, 96], [33, 96]])]; // a 7 and an L
	const md = await L.inkToMarkdown([...halves, ...letters("read", 60, 30, 4), ...corners, ...letters("thaw", 45, 96, 4)], rec);
	assert.equal(md, "D 3 read ~l ~l ~l\n\n- [ ] thaw ~l ~l ~l");
});

test("layout: an underline under one word of a short line is emphasis, not a heading", async () => {
	const strokes = [
		...letters("RIF", 20, B(0), 3), ...letters("resistant", 70, B(0), 9), hline(68, B(0) + 6, 170, B(0) + 6), // only the second word underlined
		...letters("Results", 20, B(2), 7), hline(16, B(2) + 6, 100, B(2) + 6), // underlined from the first word: a heading
		...letters("two", 20, B(3), 3),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake, { ruledPitch: 50 }), "RIF resistant\n\n## Results\n\ntwo");
});

test("layout: an i dot high over short letters stays with its line; a lone dot is no paragraph", async () => {
	const short = (text, x, b, n) => Array.from({ length: n }, (_, i) => P(i ? "~l" : text, [[x + 11 * i, b], [x + 11 * i + 4, b - 8], [x + 11 * i + 8, b]]));
	const strokes = [
		...letters("Cells", 20, B(0), 5),
		...short("x2", 20, B(1), 2), ...short("mix", 60, B(1), 3), P("~dot", [[72, B(1) - 22], [73, B(1) - 21]]), // dot 1.2 letters over x-height letters
		...letters("done", 20, B(3), 4), P("~tap", [[300, B(2) - 10], [301, B(2) - 9]]), // a pen tap alone between lines
	];
	const rec = async (s) => (s.every((x) => ["~dot", "~tap"].includes(x.color)) ? { text: ".", words: [{ text: ".", conf: 0.9 }], conf: 0.9 } : fake(s));
	assert.equal(await L.inkToMarkdown(strokes, rec, { ruledPitch: 50 }), "Cells\nx2 mix\n\ndone");
});

test("layout: a big title over a checklist is a heading", async () => {
	const sq = (x, b) => P("~box", [[x, b - 12], [x + 12, b - 12], [x + 12, b], [x, b], [x, b - 12]]);
	const big = Array.from({ length: 6 }, (_, i) => P(i ? "~L" : "Weekend", [[20 + 22 * i, 60], [28 + 22 * i, 40], [36 + 22 * i, 60]]));
	const strokes = [...big, ...[0, 1, 2].flatMap((k) => [sq(20, 100 + 30 * k), ...letters(`task${k}`, 45, 100 + 30 * k, 6)])];
	assert.equal(await L.inkToMarkdown(strokes, fake), "## Weekend\n\n- [ ] task0\n- [ ] task1\n- [ ] task2");
});

test("layout: a wavy underline cresting often under tall joined-up words is still an underline", () => {
	const w = (amp, wl) => P("~wave", Array.from({ length: 151 }, (_, i) => [2 * i, 100 + amp * Math.cos((2 * Math.PI * 2 * i) / wl)]));
	assert.equal(L.isFlatLine(w(3, 22), 30), true); // crests every 22 units under 30-unit letters
	assert.equal(L.isFlatLine(w(10, 12), 30), false); // a tall tight zigzag is not
});

test("tables: a value right after an ID that runs over the column line stays in its cell", async () => {
	const letter = (color, x, y) => P(color, [[x, y + 20], [x + 4, y], [x + 8, y + 20], [x + 12, y + 10]]);
	const id = (text, x, y, n) => Array.from({ length: n }, (_, i) => letter(i ? "~l" : text, x + 15 * i, y));
	const strokes = [
		TL(20, 50, 320, 50), TL(20, 100, 320, 100), TL(20, 150, 320, 150), TL(20, 50, 20, 150), TL(160, 50, 160, 150), TL(320, 50, 320, 150),
		...id("Patient", 30, 65, 3), ...id("INH", 175, 65, 3),
		...id("KZN-204", 40, 115, 9), letter("4", 178, 115), // the ID's last letter crosses the line at 160; the value starts 0.4 letters after it
	];
	assert.equal(await L.inkToMarkdown(strokes, fake), "| Patient | INH |\n| --- | --- |\n| KZN-204 | 4 |");
});

test("tables: an underlined heading just above a table keeps its underline; text on the border leaves it be", async () => {
	const grid = (w) => [TL(20, 47, 20 + w, 47), TL(20, 97, 20 + w, 97), TL(20, 147, 20 + w, 147), TL(20, 47, 20, 147), TL(20 + w / 2, 47, 20 + w / 2, 147), TL(20 + w, 47, 20 + w, 147)];
	const strokes = [
		...letters("Plate", 30, 37, 5), hline(25, 44, 100, 44), // heading, underlined 3 units above the table
		...grid(300), TW("A", 40, 57), TW("B", 190, 57), TW("1", 40, 107), TW("2", 190, 107),
	];
	assert.equal(await L.inkToMarkdown(strokes, fake), "## Plate\n\n| A | B |\n| --- | --- |\n| 1 | 2 |");
	// A line written right on a table as wide as it: the line under it is the table's top border, not an underline.
	const onBorder = [
		...letters("Results", 25, 44, 7), ...letters("Friday", 105, 44, 5),
		...grid(140), ...letters("A", 30, 80, 2), ...letters("B", 100, 80, 2), ...letters("1", 30, 130, 2), ...letters("2", 100, 130, 2),
	];
	assert.equal(await L.inkToMarkdown(onBorder, fake), "Results Friday\n\n| A | B |\n| --- | --- |\n| 1 | 2 |");
});

// ---------- word correction ----------

const corrOut = out.replace("core.mjs", "correct.mjs");
await esbuild.build({
	stdin: { contents: `export * from "./src/ocr/correct"; export * from "./src/ocr/lexicon"; export * from "./src/ocr/recognizer";`, resolveDir: process.cwd(), loader: "ts" },
	bundle: true,
	format: "esm",
	platform: "node",
	outfile: corrOut,
	logLevel: "silent",
});
const c = await import(corrOut);

/**
 * Fake model output for a line. Each word is a list of character slots; a slot
 * is the model's probabilities for that character, e.g. { v: 0.55, u: 0.4 }.
 * Slots sit between blank frames and words are separated by a space frame.
 */
function fakeLine(words) {
	const frames = [];
	const read = words.map((slots, wi) => {
		if (wi) frames.push({ " ": 1 });
		const w = { text: "", probs: [], spans: [], t0: frames.length, t1: 0 };
		for (const slot of slots) {
			frames.push({ _: 1 });
			const [ch, p] = Object.entries(slot).sort((a, b) => b[1] - a[1])[0];
			w.spans.push([frames.length, frames.length]);
			frames.push(slot);
			w.text += ch;
			w.probs.push(p);
		}
		frames.push({ _: 1 });
		w.t1 = frames.length - 1;
		return w;
	});
	const post = { T: frames.length, p: (t, ch) => frames[t][ch] ?? 0, gap: (t) => (frames[t]._ ?? 0) + (frames[t][" "] ?? 0) };
	return { read, post };
}
const sure = (s) => [...s].map((ch) => ({ [ch]: 0.99 }));
const fix = (...words) => {
	const { read, post } = fakeLine(words);
	return c.correctWords(read, post).map((w) => w.text).join(" ");
};

test("correct: a misread letter becomes the dictionary word the model half-saw", () => {
	assert.equal(fix([{ R: 0.95 }, { v: 0.55, u: 0.4 }, { n: 0.98 }], sure("12")), "Run 12");
	// u read as v with no runner-up: the u/v confusion table alone is just enough
	assert.equal(fix(sure("the"), [{ c: 0.97 }, { o: 0.99 }, { l: 0.99 }, { v: 0.9 }, { m: 0.98 }, { n: 0.97 }]), "the column");
});

test("correct: a word must fit the ink within e^1 of the reading, whatever its prior", () => {
	// x is the model's runner-up but less than e^-1 as likely as z (and z/x is only a weak confusion): left as read
	assert.equal(fix(sure("we"), [{ m: 0.99 }, { i: 0.99 }, { z: 0.95, x: 0.01 }, { e: 0.99 }, { d: 0.99 }]), "we mized");
	assert.equal(fix(sure("we"), [{ m: 0.99 }, { i: 0.99 }, { z: 0.6, x: 0.35 }, { e: 0.99 }, { d: 0.99 }]), "we mixed");
	// a name the lists lack stays as written even when unsure of a letter
	assert.equal(fix(sure("ask"), [{ W: 0.9 }, { u: 0.7, v: 0.25 }]), "ask Wu");
	assert.equal(fix(sure("by"), [{ N: 0.9 }, { u: 0.8, v: 0.15 }, { n: 0.7, m: 0.2 }, { n: 0.7, h: 0.2 }]), "by Nunn");
	assert.equal(fix(sure("by"), [{ O: 0.9 }, { c: 0.8, e: 0.15 }, { h: 0.7, n: 0.2 }, { i: 0.9 }, { e: 0.8 }, { n: 0.7, m: 0.2 }, { g: 0.8, q: 0.1 }]), "by Ochieng");
});

test("correct: jargon with inner capitals or digits, and changes that only drop letters, are left alone", () => {
	const unsure = (s) => [...s].map((ch) => ({ [ch]: 0.6 }));
	for (const name of ["katG", "inhA", "rpoB", "GeneXpert", "NanoDrop", "MinION", "S315T"]) assert.equal(fix(sure("the"), unsure(name)), `the ${name}`, name);
	assert.equal(fix(sure("on"), [{ X: 0.6, x: 0.3 }, ...unsure("pert")]), "on Xpert"); // not "pert"
	assert.equal(fix(sure("on"), unsure("Qubit")), "on Qubit");
});

test("correct: numbers, and units after them", () => {
	assert.equal(fix(sure("add"), sure("20"), [{ "µ": 0.9 }, { h: 0.6, L: 0.3 }]), "add 20 µL");
	assert.equal(fix(sure("for"), [{ 1: 0.9 }, { O: 0.5, 0: 0.3 }], sure("min")), "for 10 min");
	assert.equal(fix(sure("at"), [{ "-": 0.9 }, { z: 0.6, 2: 0.3 }, { o: 0.9 }, { C: 0.9 }]), "at -20C");
	// a token with a digit that ends in C is a temperature, not an acronym (BSC)
	assert.equal(fix(sure("heat"), sure("to"), [{ 6: 0.9 }, { s: 0.7, 5: 0.25 }, { C: 0.9 }]), "heat to 65C");
	// a handwritten a is a 4 or a 9: the model's own digit probability decides
	assert.equal(fix(sure("at"), [{ a: 0.8, 4: 0.15 }, { C: 0.95 }]), "at 4C");
	assert.equal(fix(sure("at"), [{ a: 0.8, 9: 0.15 }, { C: 0.95 }]), "at 9C");
	// digits run into a unit letter are written apart, never guessed into a digit (45s is not 455)
	assert.equal(fix(sure("for"), sure("45s")), "for 45 s");
	assert.equal(fix(sure("for"), [{ 4: 0.99 }, { 5: 0.99 }, { s: 0.6, 5: 0.3 }]), "for 45 s");
	assert.equal(fix(sure("at"), sure("4pm")), "at 4pm");
	// a word that merely looks like a number stays a word when no unit follows
	assert.equal(fix(sure("so"), sure("we")), "so we");
});

test("correct: a valid unit is only changed to one the ink supports as well; rare prefixes lose ties", () => {
	// µL with p as runner-up stays µL (150 pL would be a wrong value that looks right)
	assert.equal(fix(sure("add"), sure("150"), [{ "µ": 0.6, p: 0.35 }, { L: 0.95 }]), "add 150 µL");
	// pL read where µ is nearly as likely: the rare prefix loses
	assert.equal(fix(sure("add"), sure("150"), [{ p: 0.5, "µ": 0.4 }, { L: 0.95 }]), "add 150 µL");
	// ... but a clear pL is kept
	assert.equal(fix(sure("add"), sure("150"), [{ p: 0.95 }, { L: 0.95 }]), "add 150 pL");
	// nM is not silently made mM, and the case the model saw decides mm vs mM
	assert.equal(fix(sure("at"), sure("25"), [{ n: 0.6, m: 0.35 }, { M: 0.95 }]), "at 25 nM");
	assert.equal(fix(sure("cut"), sure("2"), [{ m: 0.9 }, { m: 0.85, M: 0.1 }]), "cut 2 mm");
	assert.equal(fix(sure("cut"), sure("2"), [{ m: 0.9 }, { M: 0.85, m: 0.1 }]), "cut 2 mM");
	assert.equal(fix(sure("read"), sure("at"), sure("450"), sure("nm")), "read at 450 nm");
	// a unit is never turned into a word (µm is not "um")
	assert.equal(fix(sure("beads"), [{ "µ": 0.8, u: 0.15 }, { m: 0.8 }]), "beads µm");
});

test("correct: IDs and names are kept, misread IDs fixed", () => {
	assert.equal(fix(sure("band"), sure("in"), [{ S: 0.8 }, { 1: 0.7 }]), "band in S1");
	assert.equal(fix(sure("well"), [{ A: 0.8 }, { 3: 0.7 }]), "well A3");
	assert.equal(fix(sure("band"), sure("in"), [{ R: 0.9 }, { Z: 0.5, 2: 0.3 }]), "band in R2");
	assert.equal(fix(sure("strain"), [{ H: 0.7 }, { 3: 0.6 }, { 7: 0.5 }, { R: 0.6 }, { v: 0.5 }]), "strain H37Rv");
	// sample IDs that look like numbers stay letters
	for (const id of ["D2", "P3", "S5", "B8", "O1", "Z7"]) assert.equal(fix(sure("and"), [{ [id[0]]: 0.7, [id[0] === "O" ? "0" : "2"]: 0.25 }, { [id[1]]: 0.9 }]), `and ${id}`, id);
	assert.equal(fix(sure("in"), [{ G: 0.95 }, { a: 0.6, 9: 0.3 }]), "in G9");
	// a lower-case word is not an ID ("eis" is not E15)
	assert.equal(fix(sure("and"), [{ e: 0.6 }, { i: 0.6 }, { s: 0.6 }]), "and eis");
	// an unknown word the model was sure of is left alone
	assert.equal(fix(sure("Kinyoun"), sure("stain")), "Kinyoun stain");
});

test("correct: case of a corrected first letter", () => {
	// sentence start: the capital stays (Leep is Keep, not keep)
	assert.equal(fix([{ L: 0.6, K: 0.35 }, { e: 0.99 }, { e: 0.99 }, { p: 0.99 }], sure("cold")), "Keep cold");
	// mid-sentence, unless the model saw a capital: kept, not Kept
	assert.equal(fix(sure("we"), [{ L: 0.6, K: 0.2, k: 0.15 }, { e: 0.99 }, { p: 0.99 }, { t: 0.99 }], sure("it")), "we kept it");
	// a capital I read for a small l was never a capital, and one capital does not make an acronym (not LAMP)
	assert.equal(fix(sure("the"), [{ I: 0.6, l: 0.35 }, { a: 0.99 }, { m: 0.99 }, { p: 0.99 }]), "the lamp");
	assert.equal(fix(sure("probe"), [{ "ρ": 0.6 }, { C: 0.7 }]), "probe PC");
	assert.equal(fix(sure("the"), [{ r: 0.4, q: 0.3 }, { P: 0.9 }, { C: 0.9 }, { R: 0.9 }]), "the qPCR");
	// a capital in mid-sentence that the model was unsure of becomes lower case
	assert.equal(fix(sure("spin"), [{ D: 0.6, d: 0.35 }, { o: 0.99 }, { w: 0.99 }, { n: 0.99 }]), "spin down");
});

test("correct: wave letters (m n u v w) are not made into words or [?] on confidence alone", () => {
	// a confident reading that is no word stays (units, names): no [?]
	assert.equal(fix(sure("the"), sure("mm"), sure("later")), "the mm later");
	assert.equal(fix(sure("ask"), sure("Wu")), "ask Wu");
	// an unsure wave-letter reading becomes a word only if the word fits it about as well (scribbles are not mu, no, mum)
	assert.equal(fix(sure("the"), [{ m: 0.6, n: 0.3 }, { n: 0.6, u: 0.3 }], sure("later")), "the mn later");
	assert.equal(fix(sure("the"), [{ n: 0.6, m: 0.3 }, { n: 0.6, o: 0.3 }], sure("later")), "the nn later");
	assert.equal(fix(sure("the"), [{ m: 0.6 }, { w: 0.5, u: 0.4 }, { n: 0.6, m: 0.3 }], sure("later")), "the mwn later");
	assert.equal(fix(sure("my"), [{ m: 0.6 }, { u: 0.9 }, { n: 0.55, m: 0.45 }]), "my mum");
	// a reading that is junk by every measure is [?]; a real word that is merely unsure is not
	assert.equal(fix(sure("was"), [{ q: 0.2, x: 0.15 }, { j: 0.25, k: 0.2 }, { z: 0.2, x: 0.1 }], sure("lower")), "was [?] lower");
	assert.equal(fix(sure("the"), [{ t: 0.5, k: 0.4 }, { u: 0.6, v: 0.3 }, { b: 0.7 }, { e: 0.9 }]), "the tube");
});

test("correct: a word split by a stray space is joined, two real words or a wave fragment are not", () => {
	assert.equal(fix(sure("sample"), sure("w"), sure("as"), sure("ne"), sure("gative")), "sample was negative");
	assert.equal(fix(sure("put"), sure("it"), sure("in"), sure("to"), sure("rack")), "put it in to rack");
	assert.equal(fix(sure("we"), sure("ra"), sure("n")), "we ra n");
	const { read, post } = fakeLine([sure("sample"), sure("w"), sure("as")]);
	assert.deepEqual(c.correctWords(read, post).map((w) => w.covers), [1, 2]);
});

const unsure = (s, p = 0.6) => [...s].map((ch) => ({ [ch]: p }));

test("correct: gene and target names with digits are never read as numbers", () => {
	// the model read IS6110 right but not surely: I and S look like 1 and 5, yet a name stays a name
	assert.equal(fix(unsure("IS6110", 0.9), sure("Ct"), sure("24.1")), "IS6110 Ct 24.1");
	assert.equal(fix(sure("and"), [{ I: 0.9 }, { s: 0.8 }, ...unsure("1081", 0.9)]), "and IS1081");
	for (const name of ["MPT64", "Ag85B", "Rv0678", "CFP10"]) assert.equal(fix(sure("the"), unsure(name, 0.8)), `the ${name}`, name);
	// one letter off a target is read as it (Is611o)
	assert.equal(fix(sure("the"), [{ I: 0.9 }, { s: 0.8 }, ...unsure("611", 0.9), { o: 0.6, 0: 0.3 }]), "the IS6110");
	const lex = c.defaultLexicon();
	for (const t of ["IS6110", "IS1081", "MPT64", "ESAT-6", "CFP-10", "Ag85B", "katG", "inhA", "rpoB", "embB", "gyrA", "pncA", "rrs", "eis", "Rv0678", "Xpert", "Ultra"])
		assert.ok(lex.lookup(c.foldKey(t))?.forms.includes(t), t);
});

test("correct: a number run into the next word or a call is read apart, not as digits", () => {
	assert.equal(fix(sure("tube"), [{ 3: 0.99 }, { i: 0.7, 1: 0.2 }, { s: 0.7, 5: 0.2 }], sure("cloudy")), "tube 3 is cloudy");
	assert.equal(fix(sure("INH"), [{ O: 0.8, 0: 0.15 }, { ".": 0.99 }, { 1: 0.9 }, { S: 0.9, 5: 0.05 }]), "INH 0.1 S");
	assert.equal(fix(sure("EMB"), [{ S: 0.6, 5: 0.3 }, { S: 0.9 }]), "EMB 5 S");
	// not times, ordinals, 16S, or a number before a rarer word ("7ha" is 7H9 misread, not "7 ha")
	assert.equal(fix(sure("at"), unsure("9am", 0.9)), "at 9am");
	assert.equal(fix(sure("the"), unsure("2nd", 0.9), sure("tube")), "the 2nd tube");
	assert.equal(fix(sure("the"), unsure("16S", 0.9), sure("rRNA")), "the 16S rRNA");
	assert.equal(fix(sure("check"), unsure("7ha", 0.8), sure("broth")), "check 7ha broth");
	// a run-on number must end in a digit it was read as ("4.load" is a list item, not "4.10 ad")
	assert.equal(fix([{ 4: 0.99 }, { ".": 0.98 }, ...unsure("load", 0.9)], sure("the"), sure("gel")), "4.load the gel");
	// digits read as letters in a time
	assert.equal(fix(sure("at"), [{ 1: 0.9 }, { O: 0.6, 0: 0.3 }, { a: 0.9 }, { m: 0.9 }]), "at 10am");
	assert.equal(fix(sure("at"), [{ a: 0.7, 9: 0.2 }, { a: 0.9 }, { m: 0.9 }]), "at 9am");
});

test("correct: words, abbreviations and names are not read as IDs or numbers", () => {
	assert.equal(fix(unsure("vol", 0.9), sure("2"), sure("mL")), "vol 2 mL");
	assert.equal(fix(unsure("sol", 0.85), sure("A")), "sol A");
	assert.equal(fix(unsure("obs", 0.9), sure("at"), sure("9am")), "obs at 9am");
	assert.equal(fix([{ A: 0.99 }, { b: 0.72, 6: 0.28 }], sure("1:100")), "Ab 1:100");
	assert.equal(fix(sure("all"), sure("controls"), [{ o: 0.84 }, { k: 0.33, f: 0.15 }]), "all controls ok");
	// a leading zero is rare in a number, so a word fitting nearly as well wins (ot is no 07)
	assert.equal(fix(sure("read"), [{ o: 0.64, a: 0.3 }, { t: 0.82 }], sure("10:15")), "read at 10:15");
	// ID read as I0 (D runner-up), OD read as 00
	assert.equal(fix([{ I: 0.78, D: 0.18 }, { 0: 0.51, O: 0.19, D: 0.04 }], sure("Drug")), "ID Drug");
	assert.equal(fix([{ 0: 0.99 }, { 0: 0.99 }], sure("0.84"), sure("in"), sure("K9")), "OD 0.84 in K9");
	// names spelled like an acronym stay as written (Sam is not SAM), acronyms read in mixed case take their case
	for (const name of ["Sam", "Lam", "Joe", "Vic", "Elisa", "Rema"]) assert.equal(fix(sure("ask"), sure(name)), `ask ${name}`, name);
	assert.equal(fix(sure("the"), [{ R: 0.9 }, { E: 0.9 }, { m: 0.7, M: 0.25 }, { A: 0.9 }]), "the REMA");
	// a caseless small letter takes the term's case (xpert is Xpert, ct is Ct, p4 is P4), but a unit keeps its own (45 s)
	assert.equal(fix(sure("check"), [{ x: 0.68, X: 0.2 }, ...sure("pert")]), "check Xpert");
	assert.equal(fix(sure("P4"), sure("ct"), sure("24")), "P4 Ct 24");
	assert.equal(fix(sure("p4"), sure("="), sure("72")), "P4 = 72");
	assert.equal(fix(sure("for"), sure("45"), sure("s")), "for 45 s");
	// month and weekday abbreviations are words
	assert.equal(fix(sure("14"), [{ N: 0.9 }, { o: 0.8 }, { v: 0.32, r: 0.15 }]), "14 Nov");
	assert.equal(fix(sure("on"), [{ J: 0.99 }, { U: 0.72, u: 0.27 }, { 1: 0.35, l: 0.17, I: 0.09 }]), "on Jul");
});

test("correct: a day ID read with a zero is an ID; a dropped decimal before a unit is not", () => {
	assert.equal(fix(sure("read"), [{ 0: 0.9, D: 0.09 }, { 3: 0.99 }], sure("at"), sure("noon")), "read D3 at noon");
	assert.equal(fix([{ 0: 0.81, O: 0.19 }, { 1: 0.96 }], sure("and"), sure("B8")), "O1 and B8");
	assert.equal(fix(sure("two"), [{ 0: 0.49, P: 0.45 }, { 3: 0.98 }]), "two P3");
	assert.equal(fix([{ 0: 0.81, D: 0.15, O: 0.03 }, { 1: 0.98 }, { 4: 0.99 }], sure("negative")), "D14 negative");
	// no round capital in sight: left as read; before a unit it is 05 mL, not D5
	assert.equal(fix(sure("well"), [{ 0: 0.99 }, { 3: 0.99 }]), "well 03");
	assert.equal(fix(sure("add"), [{ 0: 0.9, D: 0.08 }, { 5: 0.99 }], sure("mL")), "add 05 mL");
	// a misread drug code with a D read as O
	assert.equal(fix(sure("MIC"), sure("of"), [{ O: 0.88, D: 0.09 }, { L: 0.97 }, { M: 0.97 }]), "MIC of DLM");
	assert.equal(fix(sure("around"), [{ C: 0.99 }, { F: 0.99 }, { 2: 0.6, Z: 0.3 }]), "around CFZ");
});

test("correct: units keep their size when the ink cannot tell it", () => {
	// a µ read as M: µL, not mL
	assert.equal(fix(sure("use"), sure("25"), [{ M: 0.6, "µ": 0.3 }, { h: 0.7, L: 0.2 }]), "use 25 µL");
	// mL or µL equally likely from what was read: left as read, a visible misread beats a value off by 1000
	assert.equal(fix(sure("add"), sure("25"), [{ M: 0.5, m: 0.2, "µ": 0.2 }, { h: 0.7, L: 0.2 }]), "add 25 Mh");
	assert.equal(fix(sure("at"), sure("250"), [{ w: 0.8, n: 0.08, m: 0.08 }, { M: 0.95 }]), "at 250 wM");
	// ... but when the ink favors one prefix, that one (rM with n as runner-up is nM)
	assert.equal(fix(sure("at"), sure("250"), [{ r: 0.9, n: 0.04, m: 0.03 }, { M: 0.95 }]), "at 250 nM");
	// a unit the ink does not show is not read in for the bonus after a number (2 mt is no 2 nt)
	assert.equal(fix(sure("add"), sure("2"), [{ m: 0.99 }, { t: 0.54, k: 0.11, L: 0.02 }], sure("into")), "add 2 mt into");
	// a slash belongs to a unit with one
	assert.equal(fix(sure("RIF"), sure("0.03"), [{ "µ": 0.36, M: 0.29 }, { "/": 0.66 }], sure("in")), "RIF 0.03 µ/ in");
	assert.equal(fix(sure("BDQ"), sure("0.25"), [...sure("µg/m"), { h: 0.6, L: 0.3 }]), "BDQ 0.25 µg/mL");
	// a lone capital call after an MIC is no unit (S is not seconds), a lone capital unit stays one
	assert.equal(fix(sure("MFX"), sure("0.5"), [{ S: 0.97 }]), "MFX 0.5 S");
	assert.equal(fix(sure("RIF"), sure("1"), [{ R: 0.9 }]), "RIF 1 R");
	assert.equal(fix(sure("add"), sure("2"), [{ L: 0.9 }]), "add 2 L");
});

test("correct: the x multiplier is read as one, not as a number or an ID", () => {
	for (const m of ["x2", "x10", "2x", "10x", "1x", "1.5x"]) assert.equal(fix(sure("use"), unsure(m, 0.9), sure("buffer")), `use ${m} buffer`, m);
	// the model's own context favors a digit beside digits: an x nearly as likely as the 2 is the x
	assert.equal(fix(sure("wash"), [{ 2: 0.45, x: 0.44 }, { 3: 0.96 }], sure("with")), "wash x3 with");
	assert.equal(fix([{ 2: 0.98 }, { 2: 0.56, x: 0.37 }], sure("master"), sure("mix")), "2x master mix");
	assert.equal(fix(sure("dilute"), [{ x: 0.32, e: 0.24 }, { s: 0.44, 5: 0.43 }], sure("in")), "dilute x5 in");
	// a clear 2 stays a number, and a capital X with digits is an ID
	assert.equal(fix(sure("add"), [{ 2: 0.9, x: 0.03 }, { 3: 0.97 }], sure("tubes")), "add 23 tubes");
	assert.equal(fix(sure("from"), sure("X2")), "from X2");
	// a number before a unit is a quantity, never a multiplier
	assert.equal(fix(sure("add"), [{ 2: 0.5, x: 0.4 }, { 5: 0.97 }], sure("µL")), "add 25 µL");
});

test("correct: qPCR whose first letter the model could not make out", () => {
	assert.equal(fix([{ V: 0.23, U: 0.19 }, { P: 0.86 }, { C: 0.8 }, { R: 0.91 }], sure("plate")), "qPCR plate");
	assert.equal(fix(sure("read"), [{ y: 0.49, p: 0.06 }, { p: 0.64, P: 0.13 }, { C: 0.32, c: 0.23 }, { R: 0.82 }]), "read qPCR");
	// a first letter the model was sure of stays (dPCR is not qPCR), and a tail two terms share decides nothing
	assert.equal(fix(sure("by"), sure("dPCR")), "by dPCR");
	assert.equal(fix(sure("use"), [{ X: 0.3 }, ...sure("DNA")]), "use XDNA");
});

test("correct: table rows (cell mode): no mid-sentence lower case, no unit bonus across a cell break", () => {
	const row = (opts, ...words) => {
		const { read, post } = fakeLine(words);
		return c.correctWords(read, post, undefined, undefined, opts).map((w) => w.text).join(" ");
	};
	const header = [sure("Drug"), sure("MIC"), [{ C: 0.6, c: 0.35 }, ...sure("all")]];
	assert.equal(row({}, ...header), "Drug MIC call");
	assert.equal(row({ cell: true }, ...header), "Drug MIC Call");
	// "2" ends one cell and "mh" starts the next: in one sentence it is 2 mL, across a cell break no unit
	const cells = [sure("Vol"), sure("2"), [{ m: 0.9 }, { h: 0.6, L: 0.3 }]];
	assert.equal(row({}, ...cells), "Vol 2 mL");
	assert.equal(row({ cell: true, breaks: [0.7] }, ...cells), "Vol 2 mh");
	// a break also stops two cells' words being joined into one
	assert.equal(row({}, sure("sample"), sure("w"), sure("as")), "sample was");
	assert.equal(row({ breaks: [0.75] }, sure("sample"), sure("w"), sure("as")), "sample w as");
	// a break between a number and its unit in one cell would be wrong; breaks elsewhere leave the bonus alone
	assert.equal(row({ cell: true, breaks: [0.3] }, sure("A1"), sure("12.5"), [{ "µ": 0.9 }, { h: 0.6, L: 0.3 }]), "A1 12.5 µL");
});

test("lexicon: front-coded lists decode, lookups fold case and look-alikes", () => {
	const lex = c.defaultLexicon();
	for (const w of ["the", "tube", "supernatant", "qpcr"]) assert.ok(lex.lookup(w), w);
	assert.deepEqual(lex.unit("µl"), ["µL"]);
	assert.equal(c.foldKey("ρC"), "pc");
	assert.equal(c.latinize("reαds"), "reads");
	assert.equal(c.latinize("β"), "β");
	assert.ok(lex.near("tvbe", 1).includes("tube"));
	assert.equal(c.editDistance("kitten", "sitting", 3), 3);
});

// ---------- silent value errors: a plausible wrong value is worse than a visible misread ----------

test("correct: a sample ID whose capital the model half saw is the ID, not a number", () => {
	assert.equal(fix(sure("deposit"), [{ 2: 0.59, R: 0.3 }, { 1: 0.95 }, { 2: 0.95 }]), "deposit R12");
	assert.equal(fix([{ 4: 0.45, K: 0.3 }, { 3: 0.9 }], sure("lags"), sure("behind")), "K3 lags behind");
	assert.equal(fix(sure("for"), [{ 5: 0.5, S: 0.45 }, { 1: 0.9 }, { 2: 0.9 }]), "for S12");
	// in an ID's place (after "tube", or first in a line before a value) a tenth of the digit's odds is enough
	assert.equal(fix(sure("tube"), [{ 2: 0.8, Z: 0.12 }, { 1: 0.9 }, { 3: 0.9 }], sure("cloudy")), "tube Z13 cloudy");
	assert.equal(fix([{ 2: 0.8, R: 0.12 }, { 2: 0.9 }], sure("25.1")), "R2 25.1");
	assert.equal(fix(sure("add"), [{ 2: 0.8, Z: 0.12 }, { 1: 0.9 }, { 3: 0.9 }], sure("tubes")), "add 213 tubes");
	// a number the model read as one stays one, and so does a quantity before its unit
	assert.equal(fix(sure("tube"), [{ 2: 0.95, Z: 0.04 }, { 1: 0.95 }, { 2: 0.95 }]), "tube 212");
	assert.equal(fix(sure("add"), [{ 2: 0.6, R: 0.3 }, { 5: 0.9 }], sure("µL")), "add 25 µL");
	// a day ID read with a zero: O is the zero's twin, so D with half its weight is D
	assert.equal(fix(sure("read"), [{ 0: 0.75, O: 0.1, D: 0.06 }, { 7: 0.97 }], sure("at")), "read D7 at");
	// a run-on ID before a word is read apart (S12and is not 512 and)
	assert.equal(fix(sure("repeat"), [{ S: 0.81, s: 0.07 }, { 1: 0.61, i: 0.15 }, { 2: 0.38, Z: 0.23 }, ...sure("and")], sure("S14")), "repeat S12 and S14");
	// in a sentence an ID run into a lone S is no ID and call (G15 read GIS is not G1 S); after a drug it is
	assert.equal(fix(sure("to"), [{ G: 0.95 }, { I: 0.7, 1: 0.2 }, { S: 0.9, 5: 0.02 }]), "to GIS");
	assert.equal(fix(sure("INH"), [{ G: 0.95 }, { I: 0.7, 1: 0.2 }, { S: 0.9, 5: 0.02 }]), "INH G1 S");
});

test("correct: a look-alike letter is the digit the model saw there, or no digit", () => {
	// this hand's 1 read as t: 1 when the model saw a 1, never 7; left as read when it barely did
	assert.equal(fix(sure("repeat"), [{ s: 0.72, S: 0.24 }, { t: 0.34, T: 0.16, 1: 0.06 }, { 2: 0.55 }]), "repeat S12");
	assert.equal(fix(sure("gel"), [{ s: 0.81, S: 0.18 }, { t: 0.79, l: 0.08, 1: 0.014 }], sure("is")), "gel st is");
	// an 8 read as s in -80C is 8 where the model saw it, not 5
	assert.equal(fix(sure("at"), [{ "-": 0.9 }, { s: 0.45, 8: 0.11 }, { 0: 0.9 }, { c: 0.6 }]), "at -80C");
	// a date run together is no number: two weak look-alikes the model did not see (2A0g is no 2409)
	assert.equal(fix(sure("arrived"), [{ 2: 0.95 }, { A: 0.9 }, { 0: 0.8 }, { g: 0.9 }]), "arrived 2A0g");
	assert.equal(fix(sure("heat"), sure("to"), [{ a: 0.99 }, { s: 0.9 }, { C: 0.95 }]), "heat to 95C");
	// a gene name misread is not a number (Is6l70 is no 156170)
	assert.equal(fix(sure("target"), unsure("Is6l70", 0.8)), "target Is6l70");
	// a term whose letters were read as digits ahead of its own (00600 is OD600)
	assert.equal(fix([{ 0: 0.99 }, { 0: 0.99 }, ...sure("600")], sure("0.84")), "OD600 0.84");
});

test("correct: a day before a month", () => {
	assert.equal(fix(sure("arrived"), [{ a: 0.72, 9: 0.23 }], sure("Aug")), "arrived 9 Aug");
	// the model saw no digit: left as read ("a Feb" is visibly wrong, a guessed 4 or 9 is not)
	assert.equal(fix(sure("back"), [{ a: 0.99 }], sure("Feb")), "back a Feb");
	assert.equal(fix(sure("a"), sure("plate")), "a plate");
	// an "a" right after a word that numbers things is the 9 or 4 the model saw there, else left as read
	assert.equal(fix(sure("tube"), [{ a: 0.6, 4: 0.3 }], sure("flagged"), sure("at"), sure("day"), [{ a: 0.8, 9: 0.15 }]), "tube 4 flagged at day 9");
	assert.equal(fix(sure("at"), sure("day"), [{ a: 0.99 }]), "at day a");
	assert.equal(fix(sure("take"), sure("a"), sure("tube")), "take a tube");
});

test("correct: units with a slash keep what they measure and their prefix", () => {
	// a µ the model saw stays one: µ/mL is never U/mL (another quantity); µg/mL where the ink shows the g
	assert.equal(fix(sure("0.25"), [{ "µ": 0.96, u: 0.02 }, { "/": 0.95 }, { m: 0.76, n: 0.07 }, { L: 0.28, k: 0.11, h: 0.06 }], sure("BDQ")), "0.25 µ/mL BDQ");
	assert.equal(fix(sure("0.25"), [{ "µ": 0.96 }, { "µ": 0.4, g: 0.35 }, { "/": 0.95 }, { m: 0.76, n: 0.07 }, { L: 0.28, k: 0.11, h: 0.06 }], sure("BDQ")), "0.25 µg/mL BDQ");
	assert.equal(fix(sure("10"), sure("U/mL")), "10 U/mL");
	// mg/mL or µg/mL from M/mL: the ink does not tell, so it is left as read
	assert.equal(fix(sure("MFX"), sure("4"), [{ M: 0.6, "µ": 0.2, m: 0.15 }, { "/": 0.9 }, ...sure("mL")]), "MFX 4 M/mL");
	// each side one character off: CFU/mh is CFU/mL, cells/mk is cells/mL
	assert.equal(fix(sure("2"), [...unsure("CFU/m", 0.9), { h: 0.6, L: 0.3 }]), "2 CFU/mL");
	assert.equal(fix(sure("25"), [...unsure("cells/m", 0.9), { k: 0.4, t: 0.3, h: 0.2 }]), "25 cells/mL");
	assert.equal(fix([...unsure("2ng/µ", 0.9), { h: 0.6, L: 0.3 }], sure("AMK")), "2 ng/µL AMK");
	// a unit after "per"
	assert.equal(fix(sure("count"), sure("CFU"), sure("per"), [{ m: 0.9 }, { h: 0.6, L: 0.3 }]), "count CFU per mL");
	// a µ read as p before L
	assert.equal(fix(sure("added"), sure("100"), [{ p: 0.53, "µ": 0.13 }, { h: 0.67 }], sure("resazurin")), "added 100 µL resazurin");
	assert.equal(fix(sure("add"), sure("150"), [{ p: 0.9 }, { L: 0.95 }]), "add 150 pL");
});

test("correct: negative temperatures and S/R calls", () => {
	// no volume is negative: -80L is -80C, also run into the word before
	assert.equal(fix(sure("store"), sure("at"), sure("-80L")), "store at -80C");
	assert.equal(fix(sure("freeze"), sure("at-70L")), "freeze at -70C");
	assert.equal(fix(sure("for"), unsure("We-4410", 0.9)), "for We-4410");
	// a lone s after a drug is its call, not seconds; a run-on call after an MIC and its unit is read apart
	assert.equal(fix(sure("INH"), sure("s")), "INH S");
	assert.equal(fix(sure("for"), sure("45"), sure("s")), "for 45 s");
	assert.equal(fix(sure("ETO"), sure("8"), unsure("µg/mLR", 0.9)), "ETO 8 µg/mL R");
	// this hand's R read as 2 at the end of a row of values, when the model half saw the R
	assert.equal(fix(sure("STR"), sure("0.1"), sure("µg/mL"), [{ 2: 0.6, R: 0.19 }]), "STR 0.1 µg/mL R");
	assert.equal(fix(sure("STR"), sure("0.1"), sure("µg/mL"), [{ 2: 0.95, R: 0.02 }]), "STR 0.1 µg/mL 2");
	// and its g or h read as 9 right after a number
	assert.equal(fix(sure("spin"), sure("at"), sure("3000"), [{ 9: 0.44, g: 0.4 }], sure("for")), "spin at 3000 g for");
	assert.equal(fix(sure("rack"), sure("4"), [{ 9: 0.95 }]), "rack 4 9");
});

// ---------- recognizer ----------

const session = { inputNames: [], outputNames: [], run: async () => ({}) };
/** Model output for a dict from frames given as { char: probability } (the rest goes to the blank). */
function frames(dict, plan) {
	const C = dict.length + 1;
	const k = (ch) => dict.indexOf(ch) + 1;
	const data = new Float32Array(plan.length * C);
	plan.forEach((slot, t) => {
		let rest = 1;
		for (const [ch, p] of Object.entries(slot)) (data[t * C + k(ch)] = p), (rest -= p);
		data[t * C] += Math.max(0, rest); // blank
	});
	return { data, T: plan.length, C };
}
const ASCII = [..."0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.", " "];

test("recognizer: decode splits words with their frames and corrects them", () => {
	// frames: R _ v/u _ n _ space _ 1 _ 2
	const { data, T, C } = frames(ASCII, [{ R: 0.95 }, {}, { v: 0.55, u: 0.4 }, {}, { n: 0.98 }, {}, { " ": 0.9 }, {}, { 1: 0.99 }, {}, { 2: 0.99 }]);
	const rec = (opts) => new c.Recognizer(session, ASCII, {}, opts);
	assert.equal(rec({ correct: false }).decode(data, T, C).text, "Rvn 12");
	const r = rec().decode(data, T, C);
	assert.equal(r.text, "Run 12");
	assert.deepEqual(r.words.map((w) => w.text), ["Run", "12"]);
});

test("recognizer: look-alike classes are pooled (Greek mu is written as the micro sign)", () => {
	const dict = ["μ", "L", "ρ", "p"];
	const rec = new c.Recognizer(session, dict, {}, { correct: false });
	// μ, blank, L, blank, then ρ 0.3 + p 0.3 beat blank 0.4 only when pooled
	const { data, T, C } = frames(dict, [{ "μ": 1 }, {}, { L: 1 }, {}, { "ρ": 0.3, p: 0.3 }]);
	assert.equal(rec.decode(data, T, C).text, "µLp");
	assert.equal(c.canonicalChar("Ⅰ"), "I");
	assert.equal(c.canonicalChar("µ"), "µ");
});

test("recognizer: a dot before the first word is a bullet, alone or run into the word", () => {
	const rec = new c.Recognizer(session, ASCII, {}, { correct: false });
	const word = [{}, { m: 0.99 }, {}, { i: 0.99 }, {}, { l: 0.99 }, {}, { k: 0.99 }];
	for (const lead of [[{ ".": 0.9 }, {}, { " ": 0.9 }], [{ ".": 0.9 }]]) {
		const { data, T, C } = frames(ASCII, [...lead, ...word]);
		assert.equal(rec.decode(data, T, C).text, "· milk");
	}
	// ... but not before a number (.5 stays a decimal)
	const { data, T, C } = frames(ASCII, [{ ".": 0.9 }, {}, { 5: 0.99 }]);
	assert.equal(rec.decode(data, T, C).text, ".5");
});

test("recognizer: correction options are passed through to the corrector", () => {
	// "The Call", the C unsure: lower case in a sentence, kept in a table cell
	const plan = [{ T: 0.99 }, {}, { h: 0.99 }, {}, { e: 0.99 }, {}, { " ": 0.9 }, {}, { C: 0.6, c: 0.35 }, {}, { a: 0.99 }, {}, { l: 0.99 }, {}, { l: 0.99 }];
	const { data, T, C } = frames(ASCII, plan);
	const rec = new c.Recognizer(session, ASCII, {}, {});
	assert.equal(rec.decode(data, T, C).text, "The call");
	assert.equal(rec.decode(data, T, C, { cell: true }).text, "The Call");
});

// ---------- recognizer: line render, pieces, positions ----------

/** A canvas runtime that draws nothing (the fake model below decides what is read). */
const fakeRt = {
	createCanvas: (w, h) => {
		const ctx = { fillStyle: "", fillRect() {}, setTransform() {}, fill() {}, drawImage() {}, getImageData: (x, y, cw, ch) => ({ data: new Uint8ClampedArray(cw * ch * 4).fill(255) }) };
		return { width: w, height: h, getContext: () => ctx };
	},
	Path2D: class {},
	Tensor: class {
		constructor(type, data, dims) {
			Object.assign(this, { type, data, dims });
		}
	},
};
/** A model with one frame per 8 px of input; plan(W, call) gives each frame's character ("" = blank). */
function fakeModel(dict, plan) {
	const C = dict.length + 1, widths = [];
	return {
		widths,
		inputNames: ["x"],
		outputNames: ["y"],
		run: async (feeds) => {
			const W = feeds.x.dims[3], T = Math.floor(W / 8);
			assert.equal(feeds.x.data.length, 3 * 48 * W);
			widths.push(W);
			const frames = plan(W, widths.length - 1, T);
			const data = new Float32Array(T * C);
			for (let t = 0; t < T; t++) data[t * C + (frames[t] ? dict.indexOf(frames[t]) + 1 : 0)] = 1;
			return { y: { dims: [1, T, C], data } };
		},
	};
}
/** Strokes for a line: one upright stroke per x, `h` tall, pen `size`. */
const uprights = (xs, h = 30, size = 4, y = 10) => xs.map((x) => ({ tool: "pen", color: "auto", size, points: Array.from({ length: h + 1 }, (_, i) => [x, y + i, 0.5]) }));

test("recognizer: crowded characters are read again wider; the wider reading is kept unless it finds fewer", async () => {
	const ink = uprights([0, 10, 20, 30, 40, 50]);
	for (const [wide, expect] of [[["a", "", "b", "", "c", "", "d", "", "e"], "abcde"], [["a", "", "b"], "abcd"]]) {
		// First look: four characters with no blank frame between them (crowded).
		const model = fakeModel(ASCII, (W, call) => (call === 0 ? ["", "a", "b", "c", "d"] : wide));
		const rec = new c.Recognizer(model, ASCII, fakeRt, { correct: false });
		const r = await rec.strokes(ink);
		assert.equal(r.text, expect);
		assert.equal(model.widths.length, 2);
		assert.ok(model.widths[1] > 1.3 * model.widths[0], "read again about 1.5 times wider");
	}
	// Not crowded: one read.
	const model = fakeModel(ASCII, () => ["", "a", "", "b", "", "c"]);
	const r = await new c.Recognizer(model, ASCII, fakeRt, { correct: false }).strokes(ink, { cell: true });
	assert.equal(r.text, "abc");
	assert.equal(model.widths.length, 1);
});

test("recognizer: a line too wide for one input is read in pieces split at the widest gap, with positions in page units", async () => {
	const left = Array.from({ length: 30 }, (_, i) => i * 30), right = Array.from({ length: 30 }, (_, i) => 1200 + i * 30);
	const model = fakeModel(ASCII, (W, call, T) => {
		const f = new Array(T).fill("");
		f[1] = "a";
		f[T - 2] = "b";
		return f;
	});
	const rec = new c.Recognizer(model, ASCII, fakeRt, { correct: false });
	const r = await rec.strokes(uprights([...left, ...right]));
	assert.equal(model.widths.length, 2);
	assert.ok(model.widths.every((w) => w <= 1000));
	assert.equal(r.text, "ab ab");
	assert.deepEqual(r.chars.map((ch) => ch.c), ["a", "b", " ", "a", "b"]);
	const [a1, b1, , a2, b2] = r.chars;
	// Each character lands on its piece's ink (left piece 0..870, right piece 1200..2070, pen included).
	assert.ok(a1.x0 >= -10 && a1.x1 < 100 && b1.x0 > 750 && b1.x1 < 900, JSON.stringify([a1, b1]));
	assert.ok(a2.x0 >= 1190 && a2.x1 < 1300 && b2.x0 > 1950 && b2.x1 < 2100, JSON.stringify([a2, b2]));
	assert.ok(r.chars.every((ch) => ch.x0 <= ch.x1));
});

test("recognizer: pen width is set by the letter size, not the stored pen size", () => {
	const line = uprights([0, 10, 20], 20, 4); // pen 4 on writing whose core is about 10 high: as written
	assert.equal(c.penForReading(line), line);
	assert.ok(Math.abs(c.coreHeight(line) - 10) < 1);
	// Written zoomed out: same pen, letters under half the size; drawn with the typical width instead.
	const small = uprights([0, 10, 20], 9, 4);
	const thin = c.penForReading(small);
	assert.ok(thin[0].size < 3 && thin[0].size > 1.5, `${thin[0].size}`);
	// Written zoomed in: letters three times the size; drawn no thinner than PEN_THIN of the core.
	const big = uprights([0, 30, 60], 60, 4);
	assert.ok(c.penForReading(big)[0].size > 8);
	// Dots, dashes and a lone stroke keep their pen.
	const dots = [0, 10, 20].map((x) => ({ tool: "pen", color: "auto", size: 4, points: [[x, 5, 0.5], [x + 0.5, 5.3, 0.5]] }));
	assert.equal(c.penForReading(dots), dots);
	assert.equal(c.penForReading(small.slice(0, 1)).length, 1);
	assert.equal(c.penForReading(small.slice(0, 1))[0].size, 4);
});

test("recognizer: splitting at gaps", () => {
	const s = uprights([0, 20, 100, 120, 400]);
	assert.deepEqual(c.splitAtGaps(s, 1000).map((r) => r.length), [5]);
	assert.deepEqual(c.splitAtGaps(s, 300).map((r) => r.length), [4, 1]);
	assert.deepEqual(c.splitAtGaps(s, 60).map((r) => r.length), [2, 2, 1]);
	const one = [{ tool: "pen", color: "auto", size: 4, points: [[0, 0, 0.5], [900, 0, 0.5]] }];
	assert.deepEqual(c.splitAtGaps(one, 100).map((r) => r.length), [1]);
});

test("recognizer: a character list that is not one parses to nothing; class count", () => {
	assert.deepEqual(c.parseDict("<!doctype html><html><body>Please sign in</body></html>"), []);
	assert.deepEqual(c.parseDict("character_dict:\n- a\n- 'b'\n"), ["a", "b", " "]);
	assert.equal(new c.Recognizer(session, ASCII, {}).classes, ASCII.length + 1);
});

// ---------- downloads ----------

const assetsOut = out.replace("core.mjs", "assets.mjs");
await esbuild.build({ entryPoints: ["src/ocr/assets.ts"], bundle: true, format: "esm", platform: "node", outfile: assetsOut, logLevel: "silent" });
const A = await import(assetsOut);

test("assets: downloads are checked for size, checksum and WebAssembly magic", async () => {
	const bytes = new TextEncoder().encode("model bytes");
	const pin = { size: bytes.length, sha256: await A.sha256Hex(bytes) };
	assert.equal(await A.checkAsset(bytes, pin), null);
	assert.match(await A.checkAsset(bytes.subarray(0, 5), pin), /5 bytes/);
	assert.match(await A.checkAsset(new TextEncoder().encode("model bytez"), pin), /checksum/);
	assert.match(await A.checkAsset(bytes, pin, true), /WebAssembly/);
	assert.match(await A.checkAsset(bytes, undefined), /no checksum/);
	assert.equal(A.wasmSimdSupported(), true);
});

test("assets: the pinned runtime is the one bundled (update WASM_PINS with onnxruntime-web)", async () => {
	const { readFileSync } = await import("node:fs");
	const version = JSON.parse(readFileSync("node_modules/onnxruntime-web/package.json", "utf8")).version;
	assert.ok(A.WASM_PINS[version], `no pin for onnxruntime-web ${version}`);
	assert.equal(await A.checkAsset(readFileSync("node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm"), A.WASM_PINS[version], true), null);
	assert.deepEqual(A.assetNames("1.2.3"), { model: `${A.MODEL_NAME}.onnx`, dict: `${A.MODEL_NAME}.dict.json`, wasm: "ort-wasm-simd-threaded-1.2.3.wasm" });
});

test("assets: only files of older versions that no device used for a month are removed", () => {
	assert.ok(A.compareVersions("1.10.0", "1.9.2") > 0);
	assert.equal(A.compareVersions("0.1", "0.1.0"), 0);
	assert.ok(A.compareVersions("0.1.0", "0.2.0") < 0);
	const day = 24 * 3600 * 1000, now = 100 * day;
	const keep = ["m2.onnx", "m2.dict.json", "ort-2.wasm"];
	const files = [...keep, "m1.onnx", "ort-1.wasm", "m3.onnx", "legacy.onnx", "fresh-legacy.onnx", "notes.txt", "used-by-0.1.0.json", "used-by-0.3.0.json"].map((name) => ({
		name,
		mtime: name.startsWith("fresh") ? now - day : now - 60 * day,
	}));
	const stale = { version: "0.1.0", files: ["m1.onnx", "ort-1.wasm", "m2.dict.json"], lastUsed: now - 40 * day };
	const newer = { version: "0.3.0", files: ["m3.onnx", "ort-1.wasm"], lastUsed: now - 90 * day };
	// The old version's model goes; the runtime it shares with a newer version stays; a file no mark claims goes once it is a month old.
	assert.deepEqual(A.filesToRemove("0.2.0", keep, files, [stale, newer], now).sort(), ["legacy.onnx", "m1.onnx", "used-by-0.1.0.json"]);
	// A device still on the old version (used last week) keeps its files.
	assert.deepEqual(A.filesToRemove("0.2.0", keep, files, [{ ...stale, lastUsed: now - 7 * day }, newer], now).sort(), ["legacy.onnx"]);
});

// ---------- positions: the ink checked against where the reader put each character ----------

const C = await (async () => {
	const file = out.replace("core.mjs", "coverage.mjs");
	await esbuild.build({ stdin: { contents: `export * from "./src/ocr/coverage"; export * from "./src/ocr/ink";`, resolveDir: process.cwd(), loader: "ts" }, bundle: true, format: "esm", platform: "node", outfile: file, logLevel: "silent" });
	return import(file);
})();

// One character per stroke, 12 tall and 8 wide (a caret shape), its text in its color.
const glyph = (c, x, b, w = 8, h = 12) => P(c, [[x, b], [x + w / 2, b - h], [x + w, b]]);
const word = (text, x, b) => [...text].map((c, i) => glyph(c, x + 11 * i, b));
const xs = (s) => s.points.map((p) => p[0]);
// A reader that reads each stroke as its color (strokes colored "~..." as nothing) and says where:
// a space where strokes stand over 8 apart. `look` may change what a stroke reads as, given all the strokes read.
const posReader = (look = () => null, conf = () => 0.99) => async (strokes) => {
	const chars = [];
	let reach = -Infinity;
	for (const s of [...strokes].sort((a, b) => Math.min(...xs(a)) - Math.min(...xs(b)))) {
		const c = look(s, strokes) ?? s.color;
		if (c.startsWith("~")) continue;
		const [x0, x1] = [Math.min(...xs(s)), Math.max(...xs(s))];
		if (chars.length && x0 - reach > 8) chars.push({ c: " ", p: 1, x0: reach, x1: x0 });
		for (const ch of c) chars.push({ c: ch, p: conf(s, strokes), x0, x1 });
		reach = x1;
	}
	const text = chars.map((ch) => ch.c).join("").trim();
	const ps = chars.filter((ch) => ch.c !== " ").map((ch) => ch.p);
	const p = ps.length ? Math.min(...ps) : 0;
	return { text, words: text ? text.split(" ").map((t) => ({ text: t, conf: p })) : [], conf: ps.length ? ps.reduce((a, v) => a + v, 0) / ps.length : 0, chars };
};

test("positions: ink the reader made no character of is found, a piece of a word or a 1 is no word", () => {
	const h = 12;
	const ink = [...word("add", 20, 40), glyph("~s", 70, 40), glyph("~s", 81, 40), ...word("to", 110, 40)].map(L.item);
	const chars = [..."add"].map((c, i) => ({ c, p: 1, x0: 20 + 11 * i, x1: 28 + 11 * i })).concat([{ c: " ", p: 1, x0: 50, x1: 110 }], [..."to"].map((c, i) => ({ c, p: 1, x0: 110 + 11 * i, x1: 118 + 11 * i })));
	const unread = C.unreadInk(ink, chars, h);
	assert.equal(unread.length, 1);
	assert.deepEqual(unread[0].map((i) => i.s.color), ["~s", "~s"]);
	assert.equal(C.standsApart(unread[0], ink, 6), true);
	// A character read a little off its stroke still covers it.
	assert.equal(C.unreadInk(word("ab", 20, 40).map(L.item), [{ c: "a", p: 1, x0: 24, x1: 30 }, { c: "b", p: 1, x0: 38, x1: 44 }], h).length, 0);
});

test("positions: scribbling over a word, hatching and coils are told from writing", () => {
	const h = 12, b = 40;
	const letters4 = word("buff", 20, b).map(L.item);
	const x = L.item(P("~X", [[16, b - 12], [66, b + 2]]));
	const x2 = L.item(P("~X", [[16, b + 2], [66, b - 12]]));
	assert.equal(C.drawnOver(x, [...letters4, x, x2], h), true); // a diagonal of an X crosses the letters under it
	assert.equal(C.drawnOver(letters4[1], letters4, h), false); // a letter crosses its neighbors once at most
	const level = L.item(hline(16, b - 6, 66, b - 6));
	assert.equal(C.drawnOver(level, [...letters4, level], h), false); // a level strike is struckBy's
	const hatch = Array.from({ length: 4 }, (_, i) => [P("~h", [[20 + 8 * i, b], [36 + 8 * i, b - 12]]), P("~h", [[20 + 8 * i, b - 12], [36 + 8 * i, b]])]).flat().map(L.item);
	assert.equal(C.hatching(hatch, h).length, 1);
	const hash = [P("#", [[20, 32], [44, 32]]), P("#", [[20, 38], [44, 38]]), P("#", [[26, 26], [26, 44]]), P("#", [[36, 26], [36, 44]])].map(L.item);
	assert.equal(C.hatching(hash, h).length, 0); // a # has four strokes
	const spiral = P("~sp", Array.from({ length: 97 }, (_, i) => [100 + 8 * (0.15 + (0.85 * i) / 96) * Math.cos((2 * Math.PI * 4 * i) / 96), 30 + 8 * (0.15 + (0.85 * i) / 96) * Math.sin((2 * Math.PI * 4 * i) / 96)]));
	assert.equal(C.isCoil(L.item(spiral), h), true);
	assert.equal(C.isCoil(L.item(circle(100, 30, 8)), h), false); // an o winds once
});

test("positions: a value written over another is two layers in drawing order; a word with its t bar is not", () => {
	const h = 12, b = 40;
	const hourglass = (c, x) => P(c, [[x + 0.7, b - 12.4], [x + 8.7, b - 0.4], [x + 8.7, b - 12.4], [x + 0.7, b - 0.4]]); // written a little off the old one, as by hand
	const page = [...word("Ct", 20, b), ...word("23", 60, b), hourglass("2", 60), hourglass("8", 71), ...word("for", 100, b)].map(L.item);
	const order = new Map(page.map((it, i) => [it, i]));
	const found = C.overwrites(page, (it) => order.get(it), h);
	assert.equal(found.length, 1);
	assert.deepEqual(found[0][1].map((i) => i.s.color), ["2", "8"]);
	// Written left to right, with a t bar added after its word: no layer.
	const plain = [...word("the", 20, b), hline(18, b - 8, 30, b - 8), ...word("cat", 60, b)].map(L.item);
	const order2 = new Map(plain.map((it, i) => [it, i]));
	assert.equal(C.overwrites(plain, (it) => order2.get(it), h).length, 0);
});

test("positions: a dropped decimal point is put back where a dot sits on the baseline between two digits", () => {
	const h = 12, b = 40;
	// 22 and 50 with a gap between them for the point.
	const digits = [...word("22", 20, b), ...word("50", 46, b)];
	const dot = P("~dot", [[42, b - 1], [43, b - 0.5]]);
	const chars = [..."2250"].map((c, i) => ({ c, p: 1, x0: [20, 31, 46, 57][i], x1: [28, 39, 54, 65][i] }));
	const ink = [...digits, dot].map(L.item);
	assert.deepEqual(C.droppedPoints(chars, ink, h), [1]);
	assert.equal(C.restorePoints("Ct 2250", [{ c: "C", p: 1, x0: 0, x1: 4 }, { c: "t", p: 1, x0: 5, x1: 9 }, { c: " ", p: 1, x0: 10, x1: 19 }, ...chars], ink, h), "Ct 22.50");
	// A dot up at mid height is no point (a multiplication dot), nor is a piece touching a digit (the foot of a 4).
	assert.deepEqual(C.droppedPoints(chars, [...digits, P("~dot", [[42, b - 6], [43, b - 5.5]])].map(L.item), h), []);
	assert.deepEqual(C.droppedPoints(chars, [...digits, P("~foot", [[39, b - 1], [39.5, b]])].map(L.item), h), []);
	// A colon (a dot above the low one) is no point either.
	assert.deepEqual(C.droppedPoints(chars, [...digits, dot, P("~dot", [[42, b - 8], [43, b - 7.5]])].map(L.item), h), []);
});

test("positions: a small raised number after a digit is an exponent; a tick, a ? top or a caret is not", () => {
	const h = 12, b = 40;
	const ten = word("10", 20, b);
	const chars = [{ c: "1", p: 1, x0: 20, x1: 28 }, { c: "0", p: 1, x0: 31, x1: 39 }];
	const six = glyph("6", 42, b - 6, 5, 7);
	assert.deepEqual(C.exponents([...ten, six].map(L.item), chars, h).map((e) => e.map((i) => i.s.color)), [["6"]]);
	const minus = P("-", [[42, b - 10], [46, b - 10.3]]);
	const three = glyph("3", 48, b - 6, 5, 7);
	const minus3 = C.exponents([...ten, minus, three].map(L.item), chars, h);
	assert.equal(minus3.length, 1);
	assert.equal(C.startsWithMinus(minus3[0], h), true);
	assert.equal(C.exponents([...ten, P("'", [[43, b - 14], [43.5, b - 9]])].map(L.item), chars, h).length, 0); // 10' (a prime)
	assert.equal(C.exponents([...ten, glyph("?", 42, b - 6, 5, 7), P("~dot", [[44, b - 1], [45, b - 0.5]])].map(L.item), chars, h).length, 0); // the dot under a ?
	assert.equal(C.exponents([...ten, glyph("^", 42, b - 6, 5, 7), glyph("3", 50, b)].map(L.item), chars, h).length, 0); // a caret runs into the 3 after it
	assert.equal(C.exponents([...word("ab", 20, b), six].map(L.item), [{ c: "a", p: 1, x0: 20, x1: 28 }, { c: "b", p: 1, x0: 31, x1: 39 }], h).length, 0); // after a letter
});

test("layout: scribbles, exponents, points and run-on t bars in a line read by where the reader put its characters", async () => {
	const b = B(0);
	// Ink the reader makes nothing of: a word-wide scribble standing apart is [?]; a thin stroke (a 1) is no word.
	const blob = [P("~b", [[70, b], [74, b - 12], [78, b - 2], [82, b - 11], [86, b]]), P("~b", [[80, b], [84, b - 10], [92, b - 3]])];
	assert.equal(await L.inkToMarkdown([...word("add", 20, b), ...blob, ...word("to", 115, b)], posReader(), { ruledPitch: 50 }), "add [?] to");
	assert.equal(await L.inkToMarkdown([...word("add", 20, b), P("~1", [[75, b], [76, b - 12]]), ...word("to", 115, b)], posReader(), { ruledPitch: 50 }), "add to");
	// 3 x 10 with a small 6 up by the 0's top.
	const sci = [...word("3", 20, b), ...word("x", 40, b), ...word("10", 60, b), glyph("6", 82, b - 6, 5, 7), ...word("CFU", 100, b)];
	assert.equal(await L.inkToMarkdown(sci, posReader(), { ruledPitch: 50 }), "3 x 10^6 CFU");
	// 22.50 read as 2250, its point on the baseline between the 2 and the 5.
	assert.equal(await L.inkToMarkdown([...word("Ct", 20, b), ...word("22", 60, b), P("~dot", [[82, b - 1], [83, b - 0.5]]), ...word("50", 86, b)], posReader(), { ruledPitch: 50 }), "Ct 22.50");
	// A bar over "the" that is its t's crossbar run on: with it the t reads surely; a strike through "water" is read through.
	const bar = (x0, x1, color) => hline(x0, b - 6, x1, b - 6, color);
	const tBar = posReader((s, all) => (s.color === "l" && all.some((o) => o.color === "~tbar") ? "t" : null), (s, all) => (s.color === "l" && !all.some((o) => o.color === "~tbar") ? 0.6 : 0.99));
	assert.equal(await L.inkToMarkdown([...word("add", 20, b), ...word("lhe", 70, b), bar(70, 99, "~tbar"), ...word("tube", 120, b)], tBar, { ruledPitch: 50 }), "add the tube");
	const strike = posReader(undefined, (s, all) => (all.some((o) => o.color === "~strike") ? 0.9 : 0.99));
	assert.equal(await L.inkToMarkdown([...word("add", 20, b), ...word("water", 70, b), bar(66, 118, "~strike"), ...word("now", 140, b)], strike, { ruledPitch: 50 }), "add [?] now");
});

test("layout: a value written over another reads as the new value when that reads surely, else [?]", async () => {
	const b = B(0);
	const hourglass = (c, x) => P(c, [[x + 0.7, b - 12.4], [x + 8.7, b - 0.4], [x + 8.7, b - 12.4], [x + 0.7, b - 0.4]]); // written a little off the old one, as by hand
	const page = [...word("Ct", 20, b), ...word("23", 60, b), hourglass("2", 60), hourglass("8", 71), ...word("for", 100, b)];
	assert.equal(await L.inkToMarkdown(page, posReader(), { ruledPitch: 50 }), "Ct 28 for");
	const unsure = posReader(undefined, (s) => (s.color === "8" ? 0.4 : 0.99));
	assert.equal(await L.inkToMarkdown(page, unsure, { ruledPitch: 50 }), "Ct [?] for");
});

// ---------- layout: writing zoomed in or out, and lines that slope their own way ----------

const Z = await (async () => {
	const file = out.replace("core.mjs", "layout-scale.mjs");
	await esbuild.build({
		stdin: { contents: `export * from "./src/ocr/layout"; export * from "./src/ocr/ink"; export { lineRuns, writingScale, NORMAL_CORE } from "./src/ocr/lines";`, resolveDir: process.cwd(), loader: "ts" },
		bundle: true,
		format: "esm",
		platform: "node",
		outfile: file,
		logLevel: "silent",
	});
	return import(file);
})();
const zoom = (strokes, k) => strokes.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [x * k, y * k, p]) }));

/** Three lines of printed words, a rule and two dot bullets, at the size of a ruled page's writing. */
function zoomPage() {
	const page = [], want = [];
	for (let k = 0; k < 3; k++) {
		const words = [];
		for (let j = 0; j < 4; j++) page.push(...letters(`w${k}${j}`, 20 + 60 * j, 40 + 30 * k)), words.push(`w${k}${j}`);
		want.push(words.join(" "));
	}
	page.push(hline(20, 150, 400));
	for (let k = 0; k < 2; k++) page.push(P("~dot", [[24, 184 + 30 * k], [25, 185 + 30 * k]], 4), ...letters(`b${k}`, 50, 190 + 30 * k));
	return { page, md: `${want.join("\n")}\n\n---\n\n- b0\n- b1` };
}

test("scale: writing done zoomed in or out on a drawing canvas reads like normal writing", async () => {
	const { page, md } = zoomPage();
	assert.equal(await Z.inkToMarkdown(page, fake), md);
	assert.equal(Z.writingSize(page), 1);
	for (const k of [0.25, 0.33, 3, 4]) {
		const size = Z.writingSize(zoom(page, k));
		assert.ok(k < 1 ? size < 0.7 : size > 1.6, `zoom ${k}: measured ${size}`);
		assert.equal(await Z.inkToMarkdown(zoom(page, k), fake), md, `zoom ${k}`);
	}
	// The pen plays no part in the measure.
	assert.equal(Z.inkCoreHeight(page.map((s) => ({ ...s, size: 3 * s.size }))), Z.inkCoreHeight(page));
	assert.ok(Math.abs(Z.inkCoreHeight(zoom(page, 2)) - 2 * Z.inkCoreHeight(page)) < 0.5);
	assert.equal(Z.writingScale([], 12), null);
});

test("scale: big writing is read as written, small writing at the normal size; a ruled page as it is", async () => {
	const { page } = zoomPage();
	const seen = [];
	const reader = async (strokes) => (seen.push(...strokes), fake(strokes));
	const big = zoom(page, 3);
	await Z.inkToMarkdown(big, reader);
	assert.ok(seen.every((s) => big.includes(s)), "the reader gets the strokes as written");
	seen.length = 0;
	const small = zoom(page, 0.25);
	await Z.inkToMarkdown(small, reader);
	const reach = Math.max(...seen.flatMap((s) => s.points.map((p) => p[0])));
	assert.ok(reach > 300, `read at the normal size (right edge ${reach})`);
	seen.length = 0;
	await Z.inkToMarkdown(small, reader, { ruledPitch: 50 });
	assert.ok(seen.every((s) => small.includes(s)), "a ruled page is not resized");
});

/** Lines of joined-up words that slope 4 to 5 degrees up or down in turn, each started a pitch below the last, or lower where the two would run together; i dots over some words. */
function slopedPage() {
	const page = [], want = [];
	const slopes = [5, -5, 4, -4.5, 5];
	let y = 40;
	slopes.forEach((deg, k) => {
		const t = Math.tan((deg * Math.PI) / 180), words = [];
		for (let j = 0; j < 6; j++) {
			const x = 20 + 75 * j;
			page.push(joined(`s${k}${j}`, x, y + t * (x - 20), 60));
			if (j % 2) page.push(P("~dot", [[x + 30, y + t * (x + 10) - 18], [x + 31, y + t * (x + 10) - 17]], 4));
			words.push(`s${k}${j}`);
		}
		want.push(words.join(" "));
		const next = Math.tan(((slopes[k + 1] ?? 0) * Math.PI) / 180);
		y += 30 + Math.max(0, (t - next) * 455);
	});
	return { page, md: want.join("\n") };
}

test("deskew: lines that slope their own way are levelled one by one, with their dots, and stay one paragraph", async () => {
	const { page, md } = slopedPage();
	assert.equal(await Z.inkToMarkdown(page, fake), md);
	const runs = Z.lineRuns(page.map(Z.item), 12);
	assert.equal(runs.length, 5);
	assert.ok(runs.every((r) => Math.abs(Math.abs((Math.atan(r.slope) * 180) / Math.PI) - 4.6) < 0.8 && r.items.length >= 6));
	// Each levelled line is flat: its words' middles agree.
	const level = Z.deskew(page).map(Z.item).filter((i) => !i.s.color.startsWith("~"));
	for (let k = 0; k < 5; k++) {
		const ys = level.filter((i) => i.s.color.startsWith(`s${k}`)).map((i) => i.midY);
		assert.ok(Math.max(...ys) - Math.min(...ys) < 3, `line ${k} is level`);
	}
	// A ruled page is turned as a whole only: its lines keep their own slopes.
	const ruled = Z.deskew(page, true).map(Z.item).filter((i) => i.s.color.startsWith("s1"));
	assert.ok(Math.max(...ruled.map((i) => i.midY)) - Math.min(...ruled.map((i) => i.midY)) > 10);
});

// ---------- silent values: percent signs, lone digits, exponents, list starts, titles, overwrites, sloped paragraphs ----------

/** The author's percent sign: a slash rising to the right with a small mark above its left end and a dot after its foot. */
const percent = (x, b) => [P("~pu", [[x, b - 11], [x + 2, b - 10.5]]), P("~ps", [[x + 9, b - 9], [x, b]]), P("~pl", [[x + 11, b], [x + 11.5, b + 0.3]])];
const readChars = (spec) => spec.map(([c, x0, x1]) => ({ c, p: 0.99, x0, x1 }));

test("positions: a percent sign is found from its ink, and whatever the reader made of it is %", () => {
	const h = 12, b = 40;
	const ink = [...word("30", 20, b), ...percent(44, b), ...word("in", 75, b)].map(L.item);
	const signs = C.percentSigns(ink, h);
	assert.equal(signs.length, 1);
	assert.deepEqual(signs[0].map((i) => i.s.color), ["~pu", "~ps", "~pl"]);
	// 30% read as "307." (the slash and its upper mark a 7, the lower one a point), or the % and a point.
	const as307 = readChars([["3", 20, 28], ["0", 31, 39], ["7", 44, 53], [".", 54, 58], [" ", 58, 75], ["i", 75, 83], ["n", 86, 94]]);
	assert.equal(C.fixChars("307. in", as307, (i) => C.percentFixes(as307, signs, h).get(i)), "30% in");
	const pctDot = readChars([["3", 20, 28], ["0", 31, 39], ["%", 44, 53], [".", 55, 62], [" ", 62, 75], ["i", 75, 83], ["n", 86, 94]]);
	assert.equal(C.fixChars("30%. in", pctDot, (i) => C.percentFixes(pctDot, signs, h).get(i)), "30% in");
	// A slash between letters (w/v), or one whose upper mark is an i's dot, is no percent sign.
	assert.equal(C.percentSigns([...word("w", 20, b), P("/", [[40, b - 9], [31, b]]), ...word("v", 44, b)].map(L.item), h).length, 0);
	const iStem = P("i", [[45, b - 7], [45, b]]);
	assert.equal(C.percentSigns([...word("30", 20, b), ...percent(44, b), iStem].map(L.item), h).length, 0);
});

test("positions: a one-letter word read as a that stands as tall as a digit is that digit", () => {
	const h = 12, b = 40;
	// Small letters 8 tall; a 9 (a closed bowl at the top and a tail) and a 4 (a closed triangle, a bar and a stem) 12 tall.
	const small = (x) => P("~s", [[x, b], [x + 4, b - 8], [x + 8, b]]);
	const nine = (x, top = 12) => P("~9", [...Array.from({ length: 25 }, (_, i) => [x + 4 + 3.5 * Math.cos((2 * Math.PI * i) / 24), b - top + 3.5 - 3.5 * Math.sin((2 * Math.PI * i) / 24)]), [x + 7.5, b - top + 6], [x + 7.5, b]]);
	const four = (x) => [P("~4", [[x + 6, b - 12], [x, b - 3], [x + 7, b - 3], [x + 6, b - 12]]), P("~4", [[x + 6, b - 3], [x + 9, b - 3]]), P("~4", [[x + 7, b - 3], [x + 7, b]])];
	const saw = [small(20), small(31), small(42)];
	const on = [small(90), small(101)];
	const line = (g) => [...saw, ...g, ...on].map(L.item);
	const chars = readChars([["s", 20, 28], ["a", 31, 39], ["w", 42, 50], [" ", 50, 60], ["a", 62, 70], [" ", 70, 90], ["o", 90, 98], ["n", 101, 109]]);
	const fixed = (g) => C.fixChars("saw a on", chars, (i) => C.loneDigits(chars, line(g), h).get(i));
	assert.equal(fixed([nine(62)]), "saw 9 on");
	assert.equal(fixed(four(62)), "saw 4 on");
	assert.equal(fixed([nine(62, 8)]), "saw a on"); // as small as the letters around it: the word a
	// Hanging below the line (a g's tail), or a ring as tall as a digit: not a 9.
	assert.equal(C.letterAsDigit("g", [L.item(P("~g", [[62, b - 8], [66, b - 8], [66, b + 4], [62, b + 4]]))], saw.map(L.item), chars, h), null);
	assert.equal(C.letterAsDigit("o", [L.item(circle(66, b - 6, 5))], saw.map(L.item), chars, h), "0");
	assert.equal(C.letterAsDigit("o", [L.item(circle(66, b - 4, 4))], saw.map(L.item), chars, h), null); // an o as small as the letters
});

test("layout: an exponent read alone must agree with its other reading or the line's, else ^[?]", async () => {
	const b = B(0);
	const sci = [...word("3", 20, b), ...word("x", 40, b), ...word("10", 60, b), glyph("6", 82, b - 6, 5, 7), ...word("CFU", 100, b)];
	// Read alone (at either pen) as "s", while the line reads a 6 there: the line's 6, not 10^5.
	const alone = (all) => all.length === 1;
	assert.equal(await L.inkToMarkdown(sci, posReader((s, all) => (s.color === "6" && alone(all) ? "s" : null)), { ruledPitch: 50 }), "3 x 10^6 CFU");
	// Read alone as a 6 at its pen and an 8 with a thinner one, the line reading a ring there: neither is sure, [?].
	const blot = posReader(
		(s, all) => (s.color !== "6" ? null : !alone(all) ? "°" : s.size < 3 ? "8" : "6"),
		(s, all) => (s.color === "6" && alone(all) ? (s.size < 3 ? 0.95 : 0.8) : 0.99),
	);
	assert.equal(await L.inkToMarkdown(sci, blot, { ruledPitch: 50 }), "3 x 10^[?] CFU");
	// Both lone readings say 8: 10^8.
	const both = posReader((s, all) => (s.color === "6" ? (alone(all) ? "8" : "°") : null));
	assert.equal(await L.inkToMarkdown(sci, both, { ruledPitch: 50 }), "3 x 10^8 CFU");
});

test("structure: a list starts where most of its items say, at 1 on a tie; 0. before a number is no item", async () => {
	assert.equal(L.listStart([7, 1]), 1); // "7." misread for "1." in a list of two
	assert.equal(L.listStart([5, 5, 5]), 5);
	assert.equal(L.listStart([5, 7]), 5);
	assert.equal(L.listStart([2, 2, 3]), 2);
	assert.equal(L.listStart([]), 1);
	const word2 = (text, x, y, w = 40) => P(text, [[x, y + 20], [x + w / 3, y], [x + (2 * w) / 3, y + 20], [x + w, y + 10]]);
	// "OD 0.5" read as "0. 0.5": a line of text, not item 0.
	assert.equal(await L.inkToMarkdown([word2("0.", 20, 20, 20), word2("0.5", 60, 20), word2("=", 120, 20, 10), word2("1", 150, 20, 10)], fake), "0. 0.5 = 1");
});

test("layout: a normal-size line of capitals, IDs and calls is no title; a title written bigger is", async () => {
	// Small letters 8 tall and tall ones (b d f h k l t) 12, 9 apart; capitals 12 tall, written a little wider.
	const lower = (text, x, b) => [...text].map((ch, i) => P(i ? "~l" : text, [[x + 9 * i, b], [x + 9 * i + 3.5, b - ("bdfhklt".includes(ch) ? 12 : 8)], [x + 9 * i + 7, b]]));
	const caps = (text, x, b, size = 12) => [...text].map((ch, i) => P(i ? "~C" : text, [[x + size * i, b], [x + size * i + size / 3, b - size], [x + size * i + (2 * size) / 3, b], [x + size * i + size - 2, b - size / 2]]));
	const words = (list, b) => {
		let x = 20;
		return list.flatMap((w) => {
			const upper = /^[A-Z0-9]+$/.test(w);
			const s = upper ? caps(w, x, b) : lower(w, x, b);
			x += (upper ? 12 : 9) * w.length + 14;
			return s;
		});
	};
	const body = [["pour", "off", "the", "broth"], ["send", "to", "the", "lab"], ["read", "the", "plate"], ["check", "the", "tubes"]];
	const page = [...words(body[0], 40), ...words(body[1], 80), ...words(["INH", "R", "RIF", "S"], 120), ...words(body[2], 160), ...words(body[3], 200)];
	assert.equal(await L.inkToMarkdown(page, fake), "pour off the broth\nsend to the lab\nINH R RIF S\nread the plate\ncheck the tubes");
	const title = caps("Sputum", 20, 40, 22);
	const under = [...words(body[0], 90), ...words(body[1], 130), ...words(body[2], 170)];
	assert.equal(await L.inkToMarkdown([...title, ...under], fake), "## Sputum\n\npour off the broth\nsend to the lab\nread the plate");
});

test("positions: a short value written over another is found when its letters' boxes are level, whatever their strokes", () => {
	const h = 12, b = 40;
	// The old value's strokes sit high (a 7's bar) and low (a 2's foot); the new one's both high, the same height overall.
	const flag = (x) => P("~old", [[x, b - 12], [x + 2, b - 12], [x + 4, b - 12], [x + 6, b - 12], [x + 8, b - 12], [x + 4, b]]);
	const topHourglass = (x) => P("~new", [[x + 0.7, b - 12.4], [x + 8.7, b - 0.4], [x + 8.7, b - 12.4], [x + 0.7, b - 0.4], [x + 0.7, b - 12.4], [x + 4.7, b - 12.4], [x + 8.7, b - 12.4]]);
	const page = [...word("pH", 20, b), flag(60), glyph("~old", 71, b), topHourglass(60), topHourglass(71), ...word("after", 100, b)].map(L.item);
	const order = new Map(page.map((it, i) => [it, i]));
	const found = C.overwrites(page, (it) => order.get(it), h);
	assert.equal(found.length, 1);
	assert.deepEqual(found[0][1].map((i) => i.s.color), ["~new", "~new"]);
});

test("layout: a scribble written right after a word in print is [?], as long as it does not touch it", async () => {
	const b = B(0);
	const word7 = letters("glycine", 20, b, 7); // its last letter ends at 94
	assert.equal(await L.inkToMarkdown([...word7, zigzag("ZIG", 98, b), ...letters("one", 180, b, 3)], fake, { ruledPitch: 50 }), "glycine [?] one");
	// A zigzag that runs into the word is left to the reader.
	assert.equal(await L.inkToMarkdown([...word7, zigzag("ZIG", 91, b), ...letters("one", 180, b, 3)], fake, { ruledPitch: 50 }), "glycine ZIG one");
});

test("deskew: a line written a blank line below one that runs toward it keeps its paragraph break", async () => {
	const page = [], want = [];
	const slopes = [3, 3, 2, -2, -2];
	const starts = [40, 70, 100, 165, 195]; // a blank line before the fourth line, which runs to about a pitch from the third
	slopes.forEach((deg, k) => {
		const t = Math.tan((deg * Math.PI) / 180), words = [];
		for (let j = 0; j < 6; j++) {
			const x = 20 + 75 * j;
			page.push(joined(`p${k}${j}`, x, starts[k] + t * (x - 20), 60));
			words.push(`p${k}${j}`);
		}
		want.push(words.join(" "));
	});
	assert.equal(await Z.inkToMarkdown(page, fake), `${want.slice(0, 3).join("\n")}\n\n${want.slice(3).join("\n")}`);
});
