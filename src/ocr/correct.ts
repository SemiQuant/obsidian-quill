/**
 * Post-recognition correction of one text line.
 *
 * The recognizer's greedy reading is good per character but has no notion of
 * words: handwritten u comes out as v, 0 as o, a unit as "μh". For each
 * uncertain word we list readings it could be (nearby dictionary words,
 * numbers, sample IDs, multipliers, units) and score each one by
 *
 *     how well the model's per-frame character probabilities fit it (CTC)
 *   - how unlikely that kind of word is a priori (a cost in nats),
 *
 * then pick the best sequence for the line (a unit only follows a number).
 * The character fit uses the model's own alternatives (it often has the right
 * letter as runner-up) plus a small table of shapes handwriting OCR is known to
 * confuse, so a correction needs both visual and dictionary support. The prior
 * only breaks near ties: a dictionary word must fit the ink nearly as well as
 * what the model read (MAX_WORD_LOSS), and a valid unit is only swapped for
 * another one the ink supports at least as well, so jargon, names and units
 * the lists lack are left as written. Where two readings would give values of
 * a different size (µL or mL) or a different quantity (µg/mL or U/mL), a
 * misread the eye can see beats a wrong value that looks right: the reading is
 * left as the model spelled it. For the same reason a letter becomes a digit
 * only where the model's own digit odds there do not point elsewhere, and a
 * number never needs more than one look-alike the model did not see (2A0g is
 * left as read, not made 2409).
 *
 * Pure module: no DOM, no model; the recognizer passes the probabilities in.
 */
import { DRUGS, Lexicon, UNIT_BASES, defaultLexicon, editDistance, foldKey, latinize } from "./lexicon";

/** Per-frame character probabilities for one line, as the recognizer's CTC head produced them. */
export interface Posteriors {
	readonly T: number;
	/** Probability of character c (spelled as the model spells it) at frame t; 0 if the model has no such class. */
	p(t: number, c: string): number;
	/** Probability of no character at frame t (CTC blank or the space class). */
	gap(t: number): number;
}

/** One word as read: its text, each character's probability and frames, and the frames the word spans (inclusive). */
export interface ReadWord {
	text: string;
	probs: number[];
	spans: [number, number][];
	t0: number;
	t1: number;
}

/**
 * What a reading is: the model's own spelling (raw), a dictionary word, a
 * number, a sample ID (or a term spelled from look-alike digits: 00 is OD), a
 * multiplier (x3, 2x) or a unit.
 */
export type Kind = "word" | "number" | "id" | "mult" | "unit" | "raw";

/** One way to read a word, with its prior cost and how well the ink fits it. */
export interface Reading {
	text: string;
	kind: Kind;
	cost: number;
	fit?: number; // CTC log-likelihood of the word's frames given this text
	/** What the ink is scored as, when not the text itself (a term read over an unsure first letter). */
	ink?: string;
}

/**
 * How to read one line. The layout passes these for table rows: a row is not
 * a sentence, and a number in one cell is not the value of a unit in the next.
 */
export interface CorrectOptions {
	/** The words are a table row or cell, not a sentence: capitals stay as read (no mid-sentence lower case). */
	cell?: boolean;
	/**
	 * Where the line crosses from one table cell into the next, as fractions (0 to 1)
	 * of the line's ink width from its left edge. Words on either side of a break are
	 * never read as a number and its unit, nor joined into one word.
	 */
	breaks?: number[];
}

// ---------- tuning, all in nats (natural log units) ----------

/** A word whose least sure character is this sure is kept as read: the model was confident. */
const KEEP_CONF = 0.95;
/** Prior cost of a word that is in no list (only matters against readings that pass the fit limits below). */
const UNKNOWN_COST = 4;
/** Unknown all-caps tokens are often real acronyms or sample names, so they are cheaper. */
const UNKNOWN_CAPS_COST = 2.5;
/** Dictionary words costlier than this (the rarest level, capitalized names) do not vouch for a doubtful reading. */
const LEVEL_RARE = 1.4;
/** Numbers are about as common in lab notes as everyday words. */
const NUMBER_COST = 1;
/** An integer written with a leading zero (03, 042) is as unexpected as an unknown word: it is more often a misread ID (D3, O1). */
const LEADING_ZERO_COST = UNKNOWN_COST;
/** Sample and well IDs (S12, B7) are common in lab notes, nearly as common as numbers. */
const ID_COST = 1.5;
/**
 * Multipliers (x3, 2x, 10x buffer). The model's own sense of context favors a
 * digit beside digits, so its odds for x against 2 understate the x: a
 * multiplier wins a near tie with a number.
 */
const MULT_COST = 0.5;
/** A unit right after a number is the most predictable token in lab notes (a bonus); anywhere else it is unlikely. */
const UNIT_AFTER_NUMBER = -2;
const UNIT_ELSEWHERE = 6;
/** Pico and femto units (pL, fM) are rare in notes, and reading µL as pL would be a wrong value that looks right. */
const RARE_UNIT_COST = 5;
const RARE_UNIT = /^[pf](L|M|g|mol|m)$/;
/**
 * The most a dictionary word may lose against the reading in fit: the model
 * must find it at most e^1 (~2.7x) less likely than what it read. The prior
 * only decides between readings the ink supports about equally.
 */
const MAX_WORD_LOSS = 1;
/**
 * The most a unit may lose in fit against a reading that is no unit, so the
 * after-number bonus does not buy a unit the ink does not show ("mn" is no
 * min). When the unit the prior favors is out of reach, no unit is read at all:
 * a far-fetched mL must not let a rarer unit that happens to fit in (2 nt).
 */
const MAX_UNIT_LOSS = 3;
/** Units that differ only in prefix (µL, mL) and score within this of each other: the ink cannot tell the value, so the reading stays as read. */
const PREFIX_TIE = 1;
/** A reading made only of wave letters (m n u v w) is often a scribble: a word must fit it about as well. */
const WAVE_WORD_LOSS = 0.25;
/** On a near tie, keep what the model read. */
const TIE_MARGIN = 0.05;
/** Keep only this many readings per word for the line search. */
const MAX_CANDS = 8;
/** Smallest per-frame support for a character, so an unsupported letter costs about ln(1e-3) = -7, not -infinity. */
const FLOOR = 1e-3;
/**
 * Illegible words. Scribble-shaped ink is the layout's call (it sees the
 * strokes); here only a reading that is junk by every measure becomes [?]:
 * three or more letters, no word, number, ID or unit fits it, and the model
 * was very unsure of all of it.
 */
const JUNK_GM = 0.3; // geometric-mean character probability below which a reading is junk
const JUNK_MAX = 0.6; // ... when not even its surest character reached this
/** The model saw a space; overruling it needs this much better a fit. */
const STRAY_SPACE_COST = 1;
/** A capital in mid-sentence is about 10x rarer than lower case, so lower case wins unless the capital is 10x likelier. */
const MID_CAPITAL_ODDS = 0.1;
/** A first letter the model gave less than this, before the rest of a lab term spelled exactly ("VPCR"), is not evidence against the term. */
const UNSURE_FIRST = 0.5;
/** ... but the term pays for the letter no one saw. */
const UNSEEN_FIRST_COST = 1;
/** A runner-up capital this likely at the first digit of a number written with a leading zero makes it an ID (03 with D 9% is D3). */
const ZERO_HEAD_MIN = 0.03;
/** Capitals with a closed round shape that a zero is read for. */
const ZERO_HEADS = [..."CDGOPQU"];
/**
 * O is the zero's twin: the model gives it weight at any zero, so its odds there
 * count half against another round capital (07 with O 10% and D 5% is D7, the
 * day, not O7).
 */
const ZERO_TWIN = 0.5;
/** Capitals a leading digit other than 0 is read for, for reading a number as a sample ID (212 is R12, 43 is K3, 512 is S12). */
const HEAD_OF: Record<string, string> = { "1": "T", "2": "RZ", "4": "KA", "5": "S", "6": "G", "8": "B" };
/**
 * The model's odds for such a capital against the digit it read, from which a
 * number is an ID. Its sense of context favors a digit beside digits (see
 * MULT_COST), so a capital a quarter as likely as the digit is the capital; in
 * an ID's place (ID_PLACE, or the start of a line or row before a value) a
 * tenth. Numbers the model read as numbers come nowhere near these odds.
 */
const HEAD_ODDS = 0.25;
const HEAD_ODDS_ID_PLACE = 0.1;
/** Words a sample ID is written after (sample S12, tube K3, deposit R12). */
const ID_PLACE = new Set(
	"sample samples tube tubes well wells strain strains patient patients deposit deposits isolate isolates specimen specimens plate plates lane lanes slide slides vial vials culture cultures box rack flask bottle pellet pellets aliquot id ids".split(" ")
);
/** Words a number is written after (day 9, tube 4, rack 2), where a lone "a" is no article. */
const NUMBER_PLACE = new Set([...ID_PLACE, ..."day days week weeks rack racks box boxes cycle cycles run step row column passage".split(" ")]);
/**
 * Evidence for a digit at a character the model read as a look-alike letter
 * (its peak probability there). A digit it gives DIGIT_SEEN is one it saw; under
 * DIGIT_NOISE its digit odds are noise and say nothing.
 */
const DIGIT_SEEN = 0.04;
const DIGIT_NOISE = 0.01;
/**
 * A number reading may map at most this many weak look-alike letters (outside
 * STRONG_DIGIT_LIKE) to digits the model did not see; one more when a decimal
 * point or a C for °C confirms it is a number (2A0g is no 2409, asC is 95C).
 */
const MAX_UNSEEN = 1;
/**
 * The most a number or ID reading that changes letters may lose in fit against
 * the reading. A look-alike letter is weak evidence for a digit (a for 9 counts
 * a fifth), so this is looser than MAX_WORD_LOSS, but a token that needs several
 * unlikely letters to be a number is no number ("ats" is no 475).
 */
const MAX_NUMBER_LOSS = 2.5;

// ---------- character confusions ----------

/**
 * Shapes that handwriting recognition commonly mixes up, with how much of one
 * character's probability counts as support for the other. Letter/digit pairs
 * are strong because the model guesses between them from context it does not
 * have (is "1O" a number?); letter pairs are weaker.
 */
const CONFUSIONS: [string, string, number][] = [
	["o", "0", 0.5], ["O", "0", 0.5], ["l", "1", 0.5], ["I", "1", 0.5], ["i", "1", 0.5], ["|", "1", 0.5], ["z", "2", 0.5], ["Z", "2", 0.5],
	["s", "5", 0.5], ["S", "5", 0.5], ["B", "8", 0.3], ["&", "8", 0.3], ["b", "6", 0.3], ["G", "6", 0.3], ["g", "9", 0.3], ["q", "9", 0.3],
	["a", "9", 0.2], ["a", "4", 0.2], ["A", "4", 0.2], ["t", "7", 0.2], ["T", "7", 0.2], ["D", "0", 0.3], ["D", "O", 0.4], ["x", "2", 0.3],
	["u", "v", 0.4], ["U", "V", 0.4], ["v", "y", 0.3], ["n", "h", 0.3], ["a", "o", 0.3], ["e", "c", 0.3], ["i", "l", 0.3], ["I", "l", 0.3],
	["g", "q", 0.3], ["g", "y", 0.2], ["m", "n", 0.2], ["r", "n", 0.2], ["c", "d", 0.1], ["l", "d", 0.1], ["b", "h", 0.2], ["t", "f", 0.2],
	["e", "o", 0.1], ["u", "µ", 0.5], ["p", "µ", 0.3], ["L", "h", 0.2], ["x", "z", 0.3],
];

/** Greek letters drawn like Latin ones, and the micro sign the model only knows as Greek mu. */
const SAME_SHAPE: Record<string, string[]> = {
	"µ": ["μ"], p: ["ρ"], a: ["α"], v: ["ν"], i: ["ι"], k: ["κ"], o: ["ο"], t: ["τ"], x: ["χ", "×"], e: ["ε", "∈"], y: ["γ"], w: ["ω"],
	"-": ["–", "—", "−", "~"], "'": ["’", "′"],
};

const supportCache = new Map<string, [string, number][]>();

/**
 * Model characters that count as evidence for character c (either case), with weights.
 * Confusions are case-specific: a lower-case e looks like c, a capital E does not.
 */
function support(c: string): [string, number][] {
	const hit = supportCache.get(c);
	if (hit) return hit;
	const out = new Map<string, number>();
	const add = (x: string, w: number) => out.set(x, Math.max(out.get(x) ?? 0, w));
	for (const v of new Set([c, c.toLowerCase(), c.toUpperCase()])) {
		add(v, 1);
		for (const x of SAME_SHAPE[v] ?? []) add(x, 1);
		for (const [a, b, w] of CONFUSIONS) {
			if (a === v) add(b, w);
			if (b === v) add(a, w);
		}
	}
	const list = [...out.entries()];
	supportCache.set(c, list);
	return list;
}

// ---------- CTC fit ----------

/** Stands for any character in a fitted string: its support at a frame is everything but a gap. */
const ANY = "\u0001";

/** Fits candidate strings to one word's frames, caching per-character support rows. */
class Fitter {
	private rows = new Map<string, Float64Array>();
	private gaps: Float64Array;

	constructor(
		private post: Posteriors,
		private t0: number,
		private t1: number
	) {
		this.gaps = new Float64Array(t1 - t0 + 1);
		for (let t = t0; t <= t1; t++) this.gaps[t - t0] = Math.max(FLOOR, post.gap(t));
	}

	private row(c: string): Float64Array {
		let r = this.rows.get(c);
		if (r) return r;
		r = new Float64Array(this.t1 - this.t0 + 1);
		const sup = c === ANY ? [] : support(c);
		for (let t = this.t0; t <= this.t1; t++) {
			let s = c === ANY ? 1 - this.post.gap(t) : 0;
			for (const [x, w] of sup) s += w * this.post.p(t, x);
			r[t - this.t0] = Math.max(FLOOR, Math.min(1, s));
		}
		this.rows.set(c, r);
		return r;
	}

	/** log P(frames | text) under CTC (blank between characters, repeats need a blank). Case-blind: see caseTerm. */
	fit(text: string): number {
		const labels = [...text].map((c) => c.toLowerCase());
		const n = labels.length, S = 2 * n + 1, T = this.t1 - this.t0 + 1;
		if (!n || T < n) return -Infinity;
		const rows = labels.map((c) => this.row(c));
		let alpha = new Float64Array(S);
		let logScale = 0;
		for (let t = 0; t < T; t++) {
			const next = new Float64Array(S);
			for (let s = 0; s < S; s++) {
				let a: number;
				if (t === 0) a = s < 2 ? 1 : 0;
				else {
					a = alpha[s] + (s > 0 ? alpha[s - 1] : 0);
					if (s % 2 === 1 && s >= 3 && labels[(s - 1) / 2] !== labels[(s - 3) / 2]) a += alpha[s - 2];
				}
				next[s] = a * (s % 2 === 0 ? this.gaps[t] : rows[(s - 1) / 2][t]);
			}
			let sum = 0;
			for (let s = 0; s < S; s++) sum += next[s];
			if (sum <= 0) return -Infinity;
			for (let s = 0; s < S; s++) next[s] /= sum;
			logScale += Math.log(sum);
			alpha = next;
		}
		const end = alpha[S - 1] + (S > 1 ? alpha[S - 2] : 0);
		return end > 0 ? logScale + Math.log(end) : -Infinity;
	}
}

/** Damping for caseTerm, so the case of a letter the model barely saw decides nothing. */
const CASE_EPS = 0.01;

/**
 * Case evidence for a unit spelled over the reading's own letters (2 mm vs
 * 2 mM): for each cased letter, the log ratio of the model's peak probability
 * for it to that of its likelier case (0 when it is the likelier), at the
 * reading's character in the same place counted from the end (units differ
 * from their misreadings mostly at the front: "pom" for µm). The CTC fit is
 * case-blind, so this is what tells mm from mM.
 */
function caseTerm(w: ReadWord, text: string, post: Posteriors): number {
	const cs = [...text.replace(/ /g, "")];
	const shift = w.spans.length - cs.length;
	let s = 0;
	cs.forEach((c, i) => {
		const o = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase();
		const span = w.spans[i + shift];
		if (o === c || !span) return;
		let pc = 0, po = 0;
		for (let t = span[0]; t <= span[1]; t++) { pc = Math.max(pc, post.p(t, c)); po = Math.max(po, post.p(t, o)); }
		s += Math.log(pc + CASE_EPS) - Math.log(Math.max(pc, po) + CASE_EPS);
	});
	return s;
}

// ---------- token shapes ----------

/**
 * Letters a digit is commonly misread as, for reading a token as a number: the
 * digits each could be (a handwritten a is a 9 or a 4; the fit asks the model
 * which). Strong ones can start a number.
 */
const DIGIT_OF: Record<string, string> = { o: "0", O: "0", l: "1", I: "1", i: "1", "|": "1", z: "2", Z: "2", s: "5", S: "5", b: "6", G: "6", t: "7", T: "7", B: "8", "&": "8", g: "9", q: "9", a: "94", A: "4" };
const STRONG_DIGIT_LIKE = new Set(["o", "O", "l", "I", "i", "|", "z", "Z"]);
/** Look-alikes with one digit twin each: the model's odds for another digit say nothing against it (31.& is 31.8 though it gives 6 weight). */
const TWIN_DIGIT = new Set([...STRONG_DIGIT_LIKE, "&"]);
/** A sample ID's letter: any capital but I, which is drawn like 1 (I2 is more often 12); O1 and Z7 are IDs as read. */
const ID_HEAD = /^[A-HJ-Z]$/;

const NUMBER = /^\d+([.,:/]\d+)*$/;
const ID = /^[A-Z]\d{1,3}$/;
const SIGN = /^[-–—−~]$/;
const WAVES = /^[mnuvw]+$/i;
/** An integer written with a leading zero and no decimal point (03, 042), see LEADING_ZERO_COST. */
const LEADING_ZERO = /^0\d+$/;
const numberCost = (n: string) => (LEADING_ZERO.test(n) ? LEADING_ZERO_COST : NUMBER_COST);
/** A time of day written with am or pm (9am, 4pm, 10:30am): kept as written. */
const TIME = /^\d{1,2}([:.]\d\d)?[ap]m$/i;
/** A multiplier: x3, ×10, 2x, 10x, 1.5x (a capital X before digits is an ID: X2). */
const MULT = /^[x×]\d+(\.\d+)?$|^\d+(\.\d+)?[xX×]$/;
/** Characters an x in a multiplier is read as. */
const X_LIKE = /^[x×zZ2]$/;
/** A multiplier's factor: no leading zero (x0 and x05 are no multipliers). */
const FACTOR = /^[1-9]\d*(\.\d+)?$/;
/** Two or more letters, then two or more digits: a gene, target or strain name (IS6110, MPT64, CFP10), never a misread number. */
const LETTERS_THEN_DIGITS = /^\p{L}{2,}\d{2,}/u;
/** A word of three or more letters written Title-case: a name (Sam, Lam), even when an acronym is spelled the same (SAM, LAM). */
const TITLE = /^\p{Lu}\p{Ll}{2,}$/u;

interface Parts {
	lead: string;
	core: string;
	trail: string;
}

/** Split off punctuation around a word; a leading sign stays with the core for numbers. */
function parts(text: string): Parts {
	const m = text.match(/^([("'“‘[]*)(.*?)([.,;:!?)"'”’\]]*)$/)!;
	return m[2] ? { lead: m[1], core: m[2], trail: m[3] } : { lead: "", core: text, trail: "" };
}

const hasLetter = (s: string) => /\p{L}/u.test(s);
const isUpper = (s: string) => s === s.toUpperCase() && s !== s.toLowerCase();

/**
 * Gene, brand and sample names: letters mixed with digits (H37Rv, S315T, 7H9),
 * which the dictionary leaves alone, or a capital inside (katG, GeneXpert,
 * rpoB), which it only reads as a lab term written the same way (rPCR can be
 * qPCR, never a plain word).
 */
const hasDigitName = (core: string) => /\p{L}/u.test(core) && /\d/.test(core);
const hasInnerCapital = (s: string) => /\p{Ll}\p{Lu}/u.test(s);

/** True if `to` is `from` with letters only taken out (Xpert -> pert): no ink shows a letter that is not there. */
function onlyDeletes(from: string, to: string): boolean {
	if (to.length >= from.length) return false;
	let i = 0;
	for (const ch of from) if (ch === to[i]) i++;
	return i === to.length;
}

/** The model's peak probability for each digit (index) at one character of a word, or undefined where there is none. */
type DigitsAt = (i: number) => Float64Array | undefined;

/** Digit evidence for each character of a word, from the frames the model read it in. */
function digitEvidence(w: ReadWord, post: Posteriors): DigitsAt {
	const cache: Float64Array[] = [];
	return (i) => {
		const span = w.spans[i];
		if (!span) return undefined;
		if (cache[i]) return cache[i];
		const e = new Float64Array(10);
		for (let t = span[0]; t <= span[1]; t++) for (let d = 0; d < 10; d++) e[d] = Math.max(e[d], post.p(t, String(d)));
		return (cache[i] = e);
	};
}

/**
 * The digits a weak look-alike letter may stand for, given what the model saw
 * there. The look-alike table is a guess about shapes; the model's own digit
 * odds are evidence. When it gives another digit more weight than these, the
 * letter is that digit if the model saw it (an 8 read as s in -s0c is -80C, not
 * -50C; this hand's 1 read as t is no 7), and no digit at all if it only half
 * saw it.
 */
function digitsFor(ds: string, e: Float64Array): string | null {
	let best = 0;
	for (let d = 1; d < 10; d++) if (e[d] > e[best]) best = d;
	const mine = Math.max(...[...ds].map((d) => e[+d]));
	if (ds.includes(String(best)) || e[best] <= mine || e[best] < DIGIT_NOISE) return ds;
	return e[best] >= DIGIT_SEEN ? String(best) : null;
}

/** A way to spell a token in digits, with how many weak look-alike letters it maps to a digit the model did not see. */
interface Spelling {
	text: string;
	unseen: number;
}

/**
 * Every way to spell `body` with each look-alike letter replaced by a digit it
 * could be (at most MAX_SPELLINGS). `ev` gives the model's digit odds at each
 * character of `body` (see digitsFor); without it every weak letter counts as unseen.
 */
function digitSpellings(body: string, ev?: DigitsAt): Spelling[] | null {
	let outs: Spelling[] = [{ text: "", unseen: 0 }];
	let i = 0;
	for (const ch of body) {
		const e = ev?.(i++);
		const own = /[\d.,:/]/.test(ch);
		let ds: string | null = own ? ch : DIGIT_OF[ch];
		if (!ds) return null;
		const weak = !own && !STRONG_DIGIT_LIKE.has(ch);
		if (weak && e && !TWIN_DIGIT.has(ch)) ds = digitsFor(ds, e);
		if (!ds) return null;
		const unseen = (d: string) => (weak && !(e && e[+d] >= DIGIT_SEEN) ? 1 : 0);
		outs = outs.flatMap((o) => [...ds].map((d) => ({ text: o.text + d, unseen: o.unseen + unseen(d) }))).slice(0, MAX_SPELLINGS);
	}
	return outs;
}
const MAX_SPELLINGS = 4;
/** The spellings of `body` in digits that map at most `unseen` weak look-alikes to digits the model did not see. */
const digitStrings = (body: string, ev?: DigitsAt, unseen = Infinity) => (digitSpellings(body, ev) ?? []).filter((s) => s.unseen <= unseen).map((s) => s.text);

/** A number reading: its text, and the ink to score when that is not the text (-80L read as -80C). */
interface NumberReading {
	text: string;
	ink?: string;
}

/**
 * Readings of a token as a number (optionally signed, optionally ending in C for
 * °C), mapping look-alike letters (see digitSpellings and MAX_UNSEEN). A
 * negative number ending in L is a temperature whose C was read as L (-80L):
 * no volume is negative.
 */
function asNumbers(core: string, allowWeakStart: boolean, ev?: DigitsAt): NumberReading[] {
	let sign = "", body = core, unit = "", inkUnit = "";
	if (SIGN.test(body[0] ?? "") && body.length > 1) { sign = "-"; body = body.slice(1); }
	// A degree C read as e (a5e) is still one when a real digit comes before it ("be" is no 6C).
	if (/^[^cC]+[cC℃]$/.test(body) || /^[^eE]*\d[^eE]*[eE]$/.test(body)) { unit = "C"; body = body.slice(0, -1); }
	else if (sign && /^\d+(\.\d+)?[Ll]$/.test(body)) { unit = "C"; inkUnit = body.slice(-1); body = body.slice(0, -1); }
	if (!body || body.length > 7) return [];
	// Digits run into a unit letter (45s, 20g, -80l) are a number and its unit, not 455: no reading guesses the digit.
	if (!unit && /^[\d.,]+[sglhd]$/.test(body)) return [];
	const first = body[0];
	const decimal = /\d/.test(body) && /[.,:]/.test(body);
	if (!/\d/.test(first) && !STRONG_DIGIT_LIKE.has(first) && !allowWeakStart && !decimal && !unit) return [];
	const shift = sign ? 1 : 0;
	const most = MAX_UNSEEN + (decimal || unit ? 1 : 0);
	return (digitSpellings(body, ev && ((i) => ev(i + shift))) ?? [])
		.filter((s) => NUMBER.test(s.text) && s.unseen <= most)
		.map((s) => ({ text: sign + s.text + unit, ink: inkUnit ? sign + s.text + inkUnit : undefined }));
}

/** Shapes digits share with letters, and this hand's 1 that reads as 7, for telling a misread name with digits from a number. */
const SHAPE: Record<string, string> = { o: "0", O: "0", D: "0", l: "1", I: "1", i: "1", "|": "1", "7": "1", z: "2", Z: "2", s: "5", S: "5", b: "6", G: "6", B: "8", g: "9", q: "9" };
const shape = (s: string) => [...s].map((ch) => SHAPE[ch] ?? ch.toLowerCase()).join("");

/**
 * True if a token with letters is shaped like a lab term written with letters
 * and digits (Is6l70 or ISllo for IS6110): then it is that name misread, never
 * a number (156170). Within one character for terms of up to five, two beyond.
 */
function termShaped(core: string, lex: Lexicon): boolean {
	if (core.length < 4 || !/\p{L}/u.test(core)) return false;
	const s = shape(core);
	return lex.digitTerms().some((t) => {
		const max = t.length > 5 ? 2 : 1;
		return editDistance(s, shape(t), max) <= max;
	});
}

/**
 * Read a token as a sample/well ID: one capital letter and up to three digits
 * (S12, B7, O1). Digits may be misread as look-alike letters: one of them
 * (Ga is G9), or more of the strong ones after a capital (Ell is E11). A
 * lower-case first letter needs a real digit after it (p3 is P3; "eis" is no
 * E15) unless its capital has the same shape and the token is two characters
 * (ka is K9, ws is W5; "vol" is no V01), and no sample is number 0.
 */
const CASELESS_SHAPE = /^[ckpsuvwxz]$/;
function asIds(core: string, ev?: DigitsAt): string[] {
	if (core.length < 2 || core.length > 4) return [];
	const head = core[0].toUpperCase();
	if (/^[Iil|]/.test(core) || !ID_HEAD.test(head)) return [];
	const rest = core.slice(1);
	const mapped = rest.replace(/\d/g, "").length;
	const weak = [...rest].filter((ch) => !/\d/.test(ch) && !STRONG_DIGIT_LIKE.has(ch)).length;
	if (mapped > 1 && weak > 0) return [];
	if (core[0] !== head && mapped === rest.length && (!CASELESS_SHAPE.test(core[0]) || core.length > 2)) return [];
	return digitStrings(rest, ev && ((i) => ev(i + 1))).filter((tail) => /^\d+$/.test(tail) && !/^0+$/.test(tail) && ID.test(head + tail)).map((tail) => head + tail);
}

/**
 * The spelling of a dictionary entry to use for this reading, or null if none fits.
 * A reading with two or more capitals is an acronym, so it only becomes another
 * acronym or term (never "MATT"). A reading with one capital keeps it: a term
 * written with an initial capital (Qubit) or inner ones (NanoDrop), else the
 * plain word capitalized; it becomes an all-caps acronym (LAMP) only when there
 * is no plain word. `firstChanged` is true when the first letter was corrected:
 * the capital stays (Leep is Keep), except that a capital I read for a
 * lower-case l (Iamp) was never a capital.
 */
function spell(forms: string[], core: string, firstChanged: boolean): string | null {
	const letters = core.replace(/[^\p{L}]/gu, "");
	const terms = forms.filter((f) => f !== f.toLowerCase());
	const word = forms.find((f) => f === f.toLowerCase());
	const capitals = letters.replace(/\P{Lu}/gu, "").length;
	if (letters.length >= 2 && (isUpper(letters) || capitals >= 2)) return terms[0] ?? null;
	if (!capitals) return word ?? terms[0] ?? null;
	const mixed = terms.find((f) => !isUpper(f.replace(/[^\p{L}]/gu, "")));
	if (mixed) return mixed;
	if (!word) return terms[0] ?? null;
	const capital = isUpper(core[0]) && !(firstChanged && core[0] === "I" && word[0] === "l");
	return capital ? word[0].toUpperCase() + word.slice(1) : word;
}

/** Letters drawn alike in both cases: the model cannot see their case, so the word lists decide it. */
const CASELESS = /^[ckopsuvwxz]$/i;

/** The term (a form with capitals) that differs from `core` only in the case of caseless letters ("xpert" is Xpert, "ct" is Ct). */
function caselessTerm(forms: string[], core: string): string | undefined {
	if (forms.includes(core)) return undefined;
	return forms.find((f) => f !== f.toLowerCase() && f.length === core.length && [...f].every((ch, i) => ch === core[i] || (ch.toLowerCase() === core[i].toLowerCase() && CASELESS.test(ch))));
}

/** Letters a digit is commonly read for, to spell a term whose letters the model read as digits (00 is OD, 2N is ZN). */
const LETTER_OF: Record<string, string> = { "0": "OD", "1": "Il", "2": "Z", "5": "S", "6": "Gb", "8": "B", "9": "g" };

/**
 * Terms whose letters the model read as look-alike digits, digit for digit:
 * "00", "0D" or "O0" is OD, "2N" is ZN, "JU1" is Jul. A number written with a
 * leading zero is rare and a digit among letters is no number at all; only
 * terms written with capitals, and from a number only one with two or more
 * (no "do" from 00, D0 stays day 0). Among letters, a term one more letter
 * off is offered as a word the fit must support ("L2O" is LZD).
 */
function digitTermReadings(p: Parts, lex: Lexicon): Reading[] {
	const { lead, core, trail } = p;
	const letters = /\p{L}/u.test(core);
	if (core.length > 6 || !/\d/.test(core) || !(letters || LEADING_ZERO.test(core))) return [];
	const spellFront = (front: string, rest: string) => {
		let outs = [""];
		for (const ch of front) outs = outs.flatMap((o) => [...(LETTER_OF[ch] ?? (/\d/.test(ch) ? "" : ch))].map((l) => o + l)).slice(0, 8);
		return outs.map((o) => o + rest);
	};
	// Every character spelled as a letter, or for a number only its front, before the term's own digits (00600 is OD600).
	const outs = [...spellFront(core, ""), ...(letters ? [] : [...core].slice(2).flatMap((_, k) => spellFront(core.slice(0, k + 2), core.slice(k + 2))))];
	const term = (k: string) => lex.lookup(k)?.forms.find((x) => x.replace(/\P{Lu}/gu, "").length >= (letters ? 1 : 2));
	return outs.flatMap((t): { text: string; kind: Kind; cost: number }[] => {
		const exact = term(foldKey(t));
		if (exact) return [{ text: lead + exact + trail, kind: "id", cost: lex.lookup(foldKey(t))!.cost }];
		if (!letters || t.length < 3) return [];
		return lex.near(foldKey(t), 1).flatMap((k) => {
			const f = term(k);
			return f && f.length === t.length ? [{ text: lead + f + trail, kind: "word", cost: lex.lookup(k)!.cost }] : [];
		});
	});
}

// ---------- candidates ----------

function maxEdits(len: number): number {
	return len <= 2 ? 1 : len <= 7 ? 2 : 3;
}

/** The reading exactly as the model spelled it, with the prior cost of what it looks like. */
function readAs(w: ReadWord, lex: Lexicon): Reading {
	const { core } = parts(w.text);
	if (NUMBER.test(core.replace(/^[-–—−~]/, "").replace(/[cC℃]$/, "")) && asNumbers(core, false).some((n) => n.text === core))
		return { text: w.text, kind: "number", cost: numberCost(core) };
	// Times (9am) and multipliers (x3, 10x) are written as they are.
	if (TIME.test(core)) return { text: w.text, kind: "number", cost: NUMBER_COST };
	if (MULT.test(core)) return { text: w.text, kind: "mult", cost: MULT_COST };
	// A number and its unit run together (30s, 1.2mm) are written apart, as they were most likely meant. Only a unit
	// spelled exactly so and with a small letter: 65C stays a temperature, 2A may be a sample, 4pm is a time.
	const nu = core.match(/^(-?\d+(?:[.,]\d+)?)(\p{L}+)$/u);
	if (nu && /[\p{Ll}µ]/u.test(nu[2]) && lex.unit(foldKey(nu[2]))?.includes(nu[2]))
		return { text: w.text.replace(core, `${nu[1]} ${nu[2]}`), kind: "number", cost: NUMBER_COST };
	// A negative number ending in L is a temperature whose C was read as L (-80L is -80C: no volume is negative),
	// and one of the commonest words run into a temperature is read apart (at-70L is at -70C). The ink is scored as read.
	const temp = core.match(/^(\p{L}*)[-–—−~](\d+(?:\.\d+)?)([cCLl℃])$/u);
	const runOn = temp?.[1] ? lex.lookup(foldKey(temp[1])) : undefined;
	if (temp && (temp[1] ? temp[1].length >= 2 && runOn?.cost === 0 && runOn.forms.includes(temp[1].toLowerCase()) : /[Ll]/.test(temp[3]))) {
		const value = `-${temp[2]}C`;
		return { text: w.text.replace(core, temp[1] ? `${temp[1]} ${value}` : value), kind: "number", cost: NUMBER_COST, ink: w.text };
	}
	// I2 is a misread 12, not an ID (see ID_HEAD); a caseless small head is the capital (p4 is P4, but x2 is a multiplier).
	const id = CASELESS.test(core[0]) && core[0] !== "x" ? core[0].toUpperCase() + core.slice(1) : core;
	if (ID.test(id) && asIds(id).includes(id)) return { text: w.text.replace(core, id), kind: "id", cost: ID_COST };
	const e = lex.lookup(foldKey(core));
	if (e) {
		// A known word keeps its reading, except that terms take their own case (REmA -> REMA, Is6110 -> IS6110,
		// xpert -> Xpert). A name written Title-case stays so even when an acronym is spelled the same (Sam is not SAM).
		const unit = lex.unit(foldKey(core))?.includes(core);
		const spelled = /\p{Lu}/u.test(core) ? spell(e.forms, core, false) : core.length > 1 && !unit ? caselessTerm(e.forms, core) : null;
		const recase = spelled && foldKey(spelled) === foldKey(core) && !(TITLE.test(core) && isUpper(spelled));
		return { text: recase ? w.text.replace(core, spelled) : w.text, kind: "raw", cost: e.cost };
	}
	const letters = core.replace(/[^\p{L}]/gu, "");
	return { text: w.text, kind: "raw", cost: letters.length >= 2 && isUpper(letters) ? UNKNOWN_CAPS_COST : UNKNOWN_COST };
}

function wordReadings(p: Parts, lex: Lexicon): Reading[] {
	const { lead, core, trail } = p;
	const key = foldKey(core);
	// Units (µm, nM) are not misread words.
	if (!hasLetter(core) || /[µ°℃]/.test(core) || (lex.unit(key) && !lex.lookup(key))) return [];
	if (key.length < 2) return [];
	const out: Reading[] = [];
	// Names with digits (H37Rv, 7H9) are left alone, except one letter off a term with digits (Is611o is IS6110).
	const digits = hasDigitName(core);
	for (const k of lex.near(key, digits ? 1 : maxEdits(key.length))) {
		if (onlyDeletes(key, k)) continue;
		const e = lex.lookup(k)!;
		const text = digits ? e.forms.find((f) => /\d/.test(f)) : hasInnerCapital(core) ? e.forms.find(hasInnerCapital) : spell(e.forms, core, key[0] !== k[0]);
		if (text) out.push({ text: lead + text + trail, kind: "word", cost: e.cost });
	}
	return out;
}

/**
 * A lab term whose first letter the model could not make out, the rest spelled
 * as the term spells it ("VPCR", "2PCR", "ypCR" for qPCR; the model rarely
 * reads this hand's q as q). Scored with the first letter as any character
 * (the ink neither shows nor rules it out) plus UNSEEN_FIRST_COST, and only
 * when exactly one term ends that way.
 */
function termReadings(w: ReadWord, p: Parts, lex: Lexicon): Reading[] {
	const { lead, core, trail } = p;
	const rest = core.slice(1);
	if (core.length < 4 || !/\p{Lu}/u.test(rest) || !(w.probs[lead.length] < UNSURE_FIRST) || lex.lookup(foldKey(core))) return [];
	const terms = lex.termsEndingIn(foldKey(rest)).filter((t) => foldKey(t[0]) !== foldKey(core[0]));
	if (terms.length !== 1) return [];
	const t = terms[0];
	return [{ text: lead + t + trail, kind: "word", cost: lex.lookup(foldKey(t))!.cost + UNSEEN_FIRST_COST, ink: lead + ANY + t.slice(1) + trail }];
}

/** Units within one misread character (exact only for one-letter readings); units with a slash side by side (sideFits). */
function unitReadings(p: Parts, lex: Lexicon, exactOnly = false): Reading[] {
	const key = foldKey(p.core);
	const slash = key.includes("/");
	if (!key || key.length > (slash ? 10 : 4)) return [];
	// A slash the model read belongs to a unit with one (µg/mL), never to µL.
	const make = (u: string): Reading[] => (u.includes("/") === slash ? [{ text: p.lead + u + p.trail, kind: "unit", cost: unitCost(lex, u) }] : []);
	// A lone capital (an S or R call, a lane letter) is only a unit spelled exactly so (L, M), never a small one (s).
	if (/^\p{Lu}$/u.test(p.core)) return (lex.unit(key) ?? []).filter((u) => u === p.core).flatMap(make);
	if (exactOnly) return (lex.unit(key) ?? []).flatMap(make);
	if (slash) {
		const sides = p.core.split("/");
		if (sides.length !== 2) return [];
		return lex.slashUnits().filter((u) => u.split("/").every((side, i) => sideFits(sides[i], side, lex))).flatMap(make);
	}
	// A handwritten µ is often read as u or p, or as a capital M, so "uh", "ph" and "Mh" are also looked up as "µh"
	// (the fit then asks the model).
	const micro = /^[up]/.test(key) || /^M\p{L}/u.test(p.core) ? "µ" + key.slice(1) : key;
	const keys = new Set([key, micro].flatMap((k) => lex.nearUnits(k, k.length <= 1 ? 0 : 1)));
	return [...keys].flatMap((k) => lex.unit(k)!.flatMap(make));
}

/**
 * True if one side of a unit read with a slash may be this side of a lab unit
 * (CFU/mh is CFU/mL, µ/mL is µg/mL). A side the model read as a unit stays
 * that unit, so what a unit measures never changes (µg/mL is no U/mL, mg no
 * µg). Any other side differs only in case, or is one character off a side of
 * two or more (a lone w is no U) and keeps its first character: its prefix,
 * where a micro sign the model saw stays one and a u, p or capital M may be
 * one (as in unitReadings).
 */
function sideFits(read: string, side: string, lex: Lexicon): boolean {
	const key = foldKey(read), target = foldKey(side);
	if (read === side || (key === target && !lex.unit(key)?.includes(read))) return true;
	// A lone prefix the model read (m, µ) is the unit's start, not metres: µg/m is µg/mL.
	if (read.length === 1 && /^[fpnµmck]$/.test(read) && side.length === 2 && side[0] === read) return true;
	if (lex.unit(key)?.includes(read) || side.length < 2) return false;
	const keys = /^[up]/.test(key) || /^M/.test(read) ? [key, "µ" + key.slice(1)] : [key];
	return keys.some((k) => k[0] === target[0] && editDistance(k, target, 1) <= 1);
}

/**
 * What a unit measures (UNIT_BASES), side by side for a unit with a slash,
 * with each side's prefix unless `prefix` is false ("µ mass/m volume" for
 * µg/mL), or null for a base the table lacks.
 */
function unitSense(u: string, prefix = true): string | null {
	const out: string[] = [];
	for (const side of u.split("/")) {
		const base = UNIT_BASES[side] ? side : side.length >= 2 && /^[fpnµmck]/.test(side) && UNIT_BASES[side.slice(1)] ? side.slice(1) : null;
		if (!base) return null;
		out.push(`${prefix ? side.slice(0, side.length - base.length) : ""} ${UNIT_BASES[base]}`);
	}
	return out.join("/");
}

/**
 * Zipf prior over the unit list (most common first): the unit at rank r costs
 * ln(1 + r), so µL beats Mb on a near tie. A unit with a slash is only read
 * where the model read a slash, so it is ranked among those (µg/mL first).
 */
function unitCost(lex: Lexicon, u: string): number {
	if (RARE_UNIT.test(u)) return RARE_UNIT_COST;
	return Math.log(1 + (u.includes("/") ? lex.slashUnits().indexOf(u) : lex.unitRank(u)));
}

/** True if a word reads as a unit, or nearly as one without being an ordinary word ("μh" but not "is"). */
function mayBeUnit(w: ReadWord, lex: Lexicon): boolean {
	const key = foldKey(parts(latinize(w.text)).core);
	if (lex.unit(key)) return true;
	return key.length >= 2 && !lex.lookup(key) && lex.nearUnits(key, 1).some((u) => u.length >= 2);
}

/**
 * A multiplier whose x the model read as 2 or z ("23" for x3, "22" for 2x,
 * "xs" for x5): an x-like first or last character and a factor in the rest.
 */
function multReadings(p: Parts, ev: DigitsAt): Reading[] {
	const { lead, core, trail } = p;
	if (core.length < 2 || MULT.test(core)) return [];
	const factors = (s: string, at: number) => digitStrings(s, (i) => ev(i + at), MAX_UNSEEN).filter((f) => FACTOR.test(f));
	const out = [
		...(X_LIKE.test(core[0]) ? factors(core.slice(1), 1).map((f) => "x" + f) : []),
		...(X_LIKE.test(core[core.length - 1]) ? factors(core.slice(0, -1), 0).map((f) => f + "x") : []),
	];
	return out.map((t) => ({ text: lead + t + trail, kind: "mult", cost: MULT_COST }));
}

/** Susceptibility calls written right after an MIC (0.1S, 2R); not I, which is more often a 1. */
const CALL = /^[SR]$/;

/**
 * A number run into the word after it ("3is", "O.1S" for "0.1 S"): the number
 * and the word read apart, so the word is not guessed into digits (315, 0.15).
 * The word must be a call (S or R) or one of the commonest words ("7ha" is no
 * "7 ha"), and before a word the number must end in a digit the model read
 * ("4.load" is no "4.10 ad"; before a call, "SS" is 5 S); times (9am) and
 * ordinals (2nd) are not run-ons. After a drug (`calls`, see callPlace) the
 * call costs nothing more than the number: "0.1S" there is 0.1 S as often as
 * 0.15, so the ink decides.
 */
function runOnReadings(p: Parts, lex: Lexicon, calls: boolean, ev: DigitsAt, callsNext = false): Reading[] {
	const { lead, core, trail } = p;
	const out: Reading[] = [];
	for (let k = core.length - 1; k > 0 && /\p{L}/u.test(core[k]); k--) {
		const head = core.slice(0, k), tail = core.slice(k);
		if ((!/\d$/.test(head) && !CALL.test(tail)) || /^[ap]m$/i.test(tail)) continue;
		const e = lex.lookup(foldKey(tail));
		if (!e || (tail.length === 1 ? !CALL.test(tail) : e.cost > 0 || lex.unit(foldKey(tail)))) continue;
		const word = e.forms.includes(tail) ? tail : spell(e.forms, tail, false);
		if (!word) continue;
		const cost = calls && CALL.test(tail) ? 0 : e.cost;
		for (const { text: n } of asNumbers(head, true, ev)) out.push({ text: `${lead}${n} ${word}${trail}`, kind: "number", cost: numberCost(n) + cost });
		// An ID run into a lone call only where calls are written (after a drug, in a table row, or
		// before more calls: PO3R RS is P03 R R S): in a sentence G15 read GIS is no G1 S.
		if (tail.length > 1 || calls || callsNext) for (const id of asIds(head, ev)) out.push({ text: `${lead}${id} ${word}${trail}`, kind: "id", cost: ID_COST + cost });
	}
	return out;
}

/**
 * A time whose digits were read as look-alike letters ("1Oam" is 10am, "llam"
 * 11am, "aam" 9am): one look-alike, a digit read as one, or two strong
 * look-alikes. A word the lists know keeps its lower cost ("lam" stays LAM).
 */
function timeReadings(p: Parts, ev: DigitsAt): Reading[] {
	const m = p.core.match(/^(.{1,2})([ap]m)$/i);
	if (!m || TIME.test(p.core) || !(m[1].length === 1 || /\d/.test(m[1]) || [...m[1]].every((ch) => STRONG_DIGIT_LIKE.has(ch)))) return [];
	return digitStrings(m[1], ev).filter((d) => /^\d+$/.test(d)).map((d) => ({ text: p.lead + d + m[2] + p.trail, kind: "number", cost: NUMBER_COST }));
}

/**
 * The ID for a number written with a leading zero (03, 014, 0l): the zero is a
 * round capital the model read as a digit (D3, O1, P3). The capital is the
 * round one (ZERO_HEADS) the model itself gave the most weight there, if that
 * reaches ZERO_HEAD_MIN (the fit cannot choose: O, the zero's twin, would
 * always fit best), O's weight counting half (ZERO_TWIN).
 */
function zeroIdReadings(w: ReadWord, p: Parts, post: Posteriors): Reading[] {
	const { lead, trail } = p;
	const span = w.spans[lead.length];
	const tail = digitStrings(p.core.slice(1)).find((d) => /^\d+$/.test(d));
	if (p.core[0] !== "0" || !tail || /^0+$/.test(tail) || !span || p.core.length > 4) return [];
	let head = "", best = 0;
	for (let t = span[0]; t <= span[1]; t++)
		for (const h of ZERO_HEADS) {
			const pr = post.p(t, h) + post.p(t, h.toLowerCase());
			const score = pr * (h === "O" ? ZERO_TWIN : 1);
			if (pr >= ZERO_HEAD_MIN && score >= best) { best = score; head = h; }
		}
	return head && ID.test(head + tail) ? [{ text: lead + head + tail + trail, kind: "id", cost: ID_COST }] : [];
}

/**
 * The sample ID for a number whose first digit is a capital the model half
 * saw (212 for R12, 43 for K3, 512 for S12): the capital of that shape
 * (HEAD_OF) the model gave the most weight there, when its odds against the
 * digit reach HEAD_ODDS (HEAD_ODDS_ID_PLACE in an ID's place). A small letter
 * counts only where it has the capital's shape (s, z, k). The ink is the same
 * either way, so it is scored as the number's ink, with a cost that falls as
 * the odds rise past that line.
 */
function headIdReadings(w: ReadWord, p: Parts, post: Posteriors, idPlace: boolean): Reading[] {
	const { lead, core, trail } = p;
	const heads = HEAD_OF[core[0]];
	const span = w.spans[lead.length];
	if (!heads || !span || !/^\d{2,4}$/.test(core) || /^0+$/.test(core.slice(1))) return [];
	let head = "", pl = 0, pd = 1e-6;
	for (let t = span[0]; t <= span[1]; t++) {
		pd = Math.max(pd, post.p(t, core[0]));
		for (const h of heads) {
			const pr = post.p(t, h) + (CASELESS_SHAPE.test(h.toLowerCase()) ? post.p(t, h.toLowerCase()) : 0);
			if (pr > pl) { pl = pr; head = h; }
		}
	}
	const odds = idPlace ? HEAD_ODDS_ID_PLACE : HEAD_ODDS;
	if (!head || pl < odds * pd || !ID.test(head + core.slice(1))) return [];
	const cost = Math.max(0, NUMBER_COST - 2 * TIE_MARGIN - Math.log(pl / (odds * pd)));
	return [{ text: lead + head + core.slice(1) + trail, kind: "id", cost, ink: w.text }];
}

/** Where a word stands in its line or table cell: the words before and after it there, and whether it starts the line. */
interface Place {
	prev?: ReadWord;
	prev2?: ReadWord;
	next?: ReadWord;
	/** The word before in the line, also across a cell break, and whether this word ends the line. */
	before?: ReadWord;
	/** The word after in the line, also across a cell break. */
	after?: ReadWord;
	last: boolean;
	start: boolean;
	/** The line is a table row (see CorrectOptions). */
	cell: boolean;
}

const coreOf = (w: ReadWord | undefined) => (w ? parts(latinize(w.text)).core : "");
const isDrug = (w: ReadWord | undefined) => !!w && DRUGS.includes(coreOf(w).toUpperCase());

/** True where a sample ID is usual: after a word like "sample" or "tube" (ID_PLACE), first in a line before a value (R12 23.4), or first in a table row. */
function idPlace(place: Place): boolean {
	if (place.prev && ID_PLACE.has(foldKey(coreOf(place.prev)))) return true;
	return !place.prev && place.start && (place.cell || NUMBER.test(coreOf(place.next)));
}

/** Month names, for a day written before one. */
const MONTHS = "jan feb mar apr may jun jul aug sep sept oct nov dec".split(" ");
const WEEKDAYS = "mon tue tues wed thu thur thurs fri sat sun".split(" ");
/** True if a word is a month written with its capital (Aug), or one letter off one (Avg) that is no weekday. */
function isMonth(w: ReadWord | undefined): boolean {
	const c = coreOf(w), k = foldKey(c);
	return /^\p{Lu}/u.test(c) && (MONTHS.includes(k) || (k.length === 3 && !WEEKDAYS.includes(k) && MONTHS.some((m) => editDistance(k, m, 1) <= 1)));
}

/**
 * A lone 2 that ends a row of values after an MIC or a unit (STR 0.1 µg/mL 2):
 * the R call the model half saw, when its odds for R against the 2 reach
 * HEAD_ODDS (the model reads this hand's R as 2; a 2 it read as such comes
 * nowhere near). Scored as the digit's ink, as in headIdReadings.
 */
function callReadings(w: ReadWord, p: Parts, post: Posteriors, place: Place, lex: Lexicon): Reading[] {
	const before = coreOf(place.before);
	const span = w.spans[p.lead.length];
	if (p.core !== "2" || !place.last || !span || !(NUMBER.test(before) || before.includes("/") || lex.unit(foldKey(before)))) return [];
	let pr = 0, pd = 1e-6;
	for (let t = span[0]; t <= span[1]; t++) { pr = Math.max(pr, post.p(t, "R")); pd = Math.max(pd, post.p(t, "2")); }
	if (pr < HEAD_ODDS * pd) return [];
	return [{ text: p.lead + "R" + p.trail, kind: "word", cost: Math.max(0, NUMBER_COST - 2 * TIE_MARGIN - Math.log(pr / (HEAD_ODDS * pd))), ink: w.text }];
}

/** Units whose letter the model reads as a digit in this hand: g and h as 9 (3000 9 is 3000 g, 2 9 is 2 h). */
const UNIT_OF_DIGIT: Record<string, string> = { "9": "gh" };

/**
 * A lone digit right after a number that is the unit the model half saw there
 * (UNIT_OF_DIGIT), when its odds for the unit's letter against the digit reach
 * HEAD_ODDS_ID_PLACE: a unit is what follows a number, and the model's odds
 * for a letter there understate it as they do for an ID's capital. Scored as
 * the digit's ink; the cost leaves the unit bonus after a number
 * (UNIT_AFTER_NUMBER) to be earned by those odds.
 */
function digitUnitReadings(w: ReadWord, p: Parts, post: Posteriors, place: Place): Reading[] {
	const units = UNIT_OF_DIGIT[p.core];
	const span = w.spans[p.lead.length];
	if (!units || !span || !NUMBER.test(coreOf(place.prev))) return [];
	let pd = 1e-6;
	for (let t = span[0]; t <= span[1]; t++) pd = Math.max(pd, post.p(t, p.core));
	return [...units].flatMap((u) => {
		let pu = 0;
		for (let t = span[0]; t <= span[1]; t++) pu = Math.max(pu, post.p(t, u));
		if (pu < HEAD_ODDS_ID_PLACE * pd) return [];
		const cost = NUMBER_COST - UNIT_AFTER_NUMBER - 2 * TIE_MARGIN - Math.log(pu / (HEAD_ODDS_ID_PLACE * pd));
		return [{ text: p.lead + u + p.trail, kind: "unit", cost, ink: w.text }];
	});
}

/** True where a susceptibility call is written: right after a drug, or after a drug and its MIC (INH 0.1 S). */
function callPlace(place: Place): boolean {
	return isDrug(place.prev) || (NUMBER.test(coreOf(place.prev)) && isDrug(place.prev2));
}

function candidates(w: ReadWord, place: Place, lex: Lexicon, post: Posteriors): Reading[] {
	const { next } = place;
	const read = readAs(w, lex);
	const p = parts(w.text);
	const conf = w.probs.length ? Math.min(...w.probs) : 1;
	const ev = digitEvidence(w, post);
	const evCore: DigitsAt = (i) => ev(i + p.lead.length);
	const unitNext = !!next && mayBeUnit(next, lex);
	// A number before a unit is a quantity: with a leading zero it lost its decimal point (05 mL is 0.5 mL), it is no ID.
	const beforeUnit = !!next && !!lex.unit(foldKey(parts(latinize(next.text)).core));
	const calls = callPlace(place) && !CALL.test(coreOf(next));
	const out: Reading[] = [read, ...runOnReadings(p, lex, calls, evCore, place.cell || /^[SR]+$/.test(coreOf(place.after)))];
	if (!beforeUnit) out.push(...zeroIdReadings(w, p, post), ...headIdReadings(w, p, post, idPlace(place)));
	// A lone s or r right after a drug (or its MIC) is the call, not seconds.
	if (calls && /^[sr]$/.test(p.core)) out.push({ text: p.lead + p.core.toUpperCase() + p.trail, kind: "word", cost: 0, ink: w.text });
	out.push(...callReadings(w, p, post, place, lex), ...digitUnitReadings(w, p, post, place));
	// A number run into its unit with a slash (2ng/µh is 2 ng/µL): read apart, the unit as it would be after the number.
	const numUnit = p.core.match(/^(\d+(?:[.,]\d+)?)([^\d.,][^/]*\/.+)$/);
	if (numUnit)
		for (const u of unitReadings({ lead: "", core: numUnit[2], trail: "" }, lex, conf >= KEEP_CONF))
			out.push({ text: `${p.lead}${numUnit[1]} ${u.text}${p.trail}`, kind: "number", cost: NUMBER_COST + u.cost + UNIT_AFTER_NUMBER });
	// An MIC's unit run into the call after it (µg/mLS is µg/mL S): the unit read apart from the call.
	const unitCall = p.core.match(/^(.{2,})([SRs])$/);
	if (unitCall && NUMBER.test(coreOf(place.prev)) && isDrug(place.prev2))
		for (const u of unitReadings({ lead: p.lead, core: unitCall[1], trail: "" }, lex))
			if (u.text.includes("/")) out.push({ ...u, text: `${u.text} ${unitCall[2].toUpperCase()}${p.trail}` });
	// A day before a month (9 Aug read as "a Aug"), or an "a" right after a word that numbers things (day a, tube a):
	// a lone letter there is no word, and is the digit it looks like when the model saw that digit (a weak
	// look-alike) or the shapes are twins (l Feb is 1 Feb). Where the model saw no digit it stays as read.
	if (((isMonth(next) && /^\p{L}$/u.test(p.core)) || (p.core === "a" && NUMBER_PLACE.has(foldKey(coreOf(place.prev))))) && DIGIT_OF[p.core]) {
		read.cost = Math.max(read.cost, UNKNOWN_COST);
		for (const d of digitSpellings(p.core, evCore) ?? []) if (!d.unseen) out.push({ text: p.lead + d.text + p.trail, kind: "number", cost: NUMBER_COST });
	}
	if (read.kind === "number") {
		out.push(...digitTermReadings(p, lex));
		if (conf < KEEP_CONF) out.push(...multReadings(p, evCore));
	}
	if (conf >= KEEP_CONF || read.kind === "number" || read.kind === "id" || read.kind === "mult") return [...out, ...unitReadings(p, lex, true)];
	out.push(...unitReadings(p, lex), ...wordReadings(p, lex), ...termReadings(w, p, lex), ...digitTermReadings(p, lex), ...multReadings(p, evCore), ...timeReadings(p, evCore));
	// Gene and target names with digits (IS6110, also when misread as Is6l70) are never read as numbers or IDs.
	if (LETTERS_THEN_DIGITS.test(p.core) || termShaped(p.core, lex)) return out;
	for (const num of asNumbers(p.core, unitNext, evCore))
		out.push({ text: p.lead + num.text + p.trail, kind: "number", cost: numberCost(num.text), ink: num.ink && p.lead + num.ink + p.trail });
	for (const id of asIds(p.core, evCore)) out.push({ text: p.lead + id + p.trail, kind: "id", cost: ID_COST });
	return out;
}

/**
 * True if the ink supports a reading enough for it to replace what the model
 * read: a dictionary word must fit nearly as well (MAX_WORD_LOSS, tighter for
 * wave-letter readings that may be scribbles); no reading may only drop
 * letters the model saw; a reading that is already a valid unit only becomes
 * another unit the ink fits at least as well (or nearly as well, from a rare
 * one: pL is more often a misread µL than the reverse); and any other reading
 * only becomes a unit the ink nearly shows (MAX_UNIT_LOSS). A number or ID
 * spelled from letters must fit within MAX_NUMBER_LOSS.
 */
function admissible(c: Reading, read: Reading, w: ReadWord, readUnitFit: number | null): boolean {
	const core = parts(c.text).core, readCore = parts(read.text).core;
	if ((c.kind === "word" || c.kind === "unit") && onlyDeletes(foldKey(readCore), foldKey(core))) return false;
	if (c.kind === "word") return c.fit! >= read.fit! - (WAVES.test(readCore) ? WAVE_WORD_LOSS : MAX_WORD_LOSS);
	if ((c.kind === "number" || c.kind === "id") && /\p{L}/u.test(readCore) && !c.ink) return c.fit! >= read.fit! - MAX_NUMBER_LOSS;
	// A valid unit never becomes one that measures something else, only another spelling of the same quantity.
	if (c.kind === "unit" && readUnitFit !== null && core !== readCore)
		return foldKey(core) === foldKey(readCore) || unitSense(core, false) === unitSense(readCore, false) ? c.fit! >= readUnitFit - (RARE_UNIT.test(readCore) ? MAX_WORD_LOSS : 0) : false;
	if (c.kind === "unit" && readUnitFit === null) return c.fit! >= read.fit! - MAX_UNIT_LOSS;
	return true;
}

/** True if the unit the prior favors (best fit minus cost) is within MAX_UNIT_LOSS of the reading's fit, or no unit is offered. */
function unitInReach(rs: Reading[], read: Reading): boolean {
	const units = rs.filter((c) => c.kind === "unit" && c.fit! > -Infinity);
	if (!units.length) return true;
	const top = units.reduce((a, b) => (b.fit! - b.cost > a.fit! - a.cost ? b : a));
	return top.fit! >= read.fit! - MAX_UNIT_LOSS;
}

// ---------- line search ----------

/** The unit bonus applies to a unit right after a number or "per" in the same cell (`cut`: a cell break lies between them). */
function transition(prev: Reading | null, cur: Reading, cut = false): number {
	if (cur.kind !== "unit") return 0;
	return (prev?.kind === "number" || (!!prev && /^per$/i.test(parts(prev.text).core))) && !cut ? UNIT_AFTER_NUMBER : UNIT_ELSEWHERE;
}

const geoMean = (ps: number[]) => (ps.length ? Math.exp(ps.reduce((a, p) => a + Math.log(Math.max(p, 1e-6)), 0) / ps.length) : 1);

/** True if a reading is junk that nothing explains (see JUNK_GM). */
function illegible(w: ReadWord, chosen: Reading, read: Reading): boolean {
	const { core } = parts(w.text);
	if (chosen !== read || !/^\p{L}{3,}$/u.test(core) || read.cost < UNKNOWN_COST) return false;
	return geoMean(w.probs) < JUNK_GM && Math.max(...w.probs) < JUNK_MAX;
}

/**
 * Lower-case a known word that is capitalized in mid-sentence, unless the
 * capital is clearly what was written (MID_CAPITAL_ODDS): the model's odds for
 * the two cases of the word's first letter where it read its first letter
 * (also when that letter was corrected: kept read as Lept is kept, not Kept).
 */
function midSentenceCase(text: string, w: ReadWord, prev: string | undefined, post: Posteriors, lex: Lexicon): string {
	const { lead, core, trail } = parts(text);
	if (prev === undefined || /[.!?:]$/.test(prev) || !/^\p{Lu}\p{Ll}+$/u.test(core) || lead !== parts(w.text).lead) return text;
	const e = lex.lookup(foldKey(core));
	if (!e || !e.forms.includes(core.toLowerCase()) || e.forms.some((f) => f[0] !== f[0].toLowerCase())) return text;
	const [t0, t1] = w.spans[lead.length];
	let up = 0, lo = 0;
	for (let t = t0; t <= t1; t++) { up = Math.max(up, post.p(t, core[0])); lo = Math.max(lo, post.p(t, core[0].toLowerCase())); }
	return lo >= MID_CAPITAL_ODDS * up ? lead + core.toLowerCase() + trail : text;
}

/** Readings of one word, scored against its frames; the reading as spelled comes first. */
function readings(raw: ReadWord, place: Place, post: Posteriors, lex: Lexicon): Reading[] {
	const w = { ...raw, text: latinize(raw.text) };
	const fitter = new Fitter(post, Math.max(0, w.t0), Math.min(post.T - 1, w.t1));
	const seen = new Map<string, Reading>();
	for (const c of candidates(w, place, lex, post)) {
		const k = `${c.kind}:${c.text}:${c.ink ?? ""}`;
		if (!seen.has(k) || seen.get(k)!.cost > c.cost) seen.set(k, c);
	}
	const all = [...seen.values()];
	// A space put into a reading (30 s) is layout, not ink.
	for (const c of all) c.fit = fitter.fit((c.ink ?? c.text).replace(/ /g, "")) + (c.kind === "unit" ? caseTerm(w, c.text, post) : 0);
	const [read, ...rest] = all;
	const readCore = parts(w.text).core;
	const readUnitFit = lex.unit(foldKey(readCore))?.includes(readCore) ? read.fit! + caseTerm(w, w.text, post) : null;
	for (const c of rest) c.cost += TIE_MARGIN;
	const units = readUnitFit !== null || unitInReach(rest, read);
	const ok = rest.filter((c) => c.fit! > -Infinity && (units || c.kind !== "unit") && admissible(c, read, w, readUnitFit));
	ok.sort((a, b) => b.fit! - b.cost - (a.fit! - a.cost));
	return [read, ...ok.slice(0, MAX_CANDS - 1)];
}

/** Best reading per word for the whole line (Viterbi: only a unit depends on the word before it). `cuts`: words that start a new cell. */
function bestPath(lists: Reading[][], cuts: Set<number>): Reading[] {
	let best = lists[0].map((c) => ({ score: c.fit! - c.cost - transition(null, c), back: -1 }));
	const backs: number[][] = [];
	for (let i = 1; i < lists.length; i++) {
		const cur = lists[i].map((c) => {
			let top = -Infinity, arg = 0;
			lists[i - 1].forEach((p, j) => {
				const s = best[j].score - transition(p, c, cuts.has(i));
				if (s > top) { top = s; arg = j; }
			});
			return { score: top + c.fit! - c.cost, back: arg };
		});
		backs.push(cur.map((c) => c.back));
		best = cur;
	}
	let j = best.reduce((bi, b, i, arr) => (b.score > arr[bi].score ? i : bi), 0);
	const chosen = new Array<Reading>(lists.length);
	for (let i = lists.length - 1; i >= 0; i--) {
		chosen[i] = lists[i][j];
		if (i > 0) j = backs[i - 1][j];
	}
	return chosen;
}

/** The unit with its SI prefix taken off (mL -> L, nM -> M, µg -> g), or null when it has none. */
function unitBase(u: string): string | null {
	return u.length >= 2 && /^[fpnµmck]/.test(u) ? u.slice(1) : null;
}

/**
 * A unit chosen over a reading that was no unit, when another unit of the same
 * quantity but a different prefix scores nearly as well ("Mh" as mL or µL,
 * "rM" as mM or nM): the ink does not tell the value, so the reading is kept
 * as read. A visible misread is safer than a value off by 1000.
 */
function prefixInDoubt(c: Reading, list: Reading[], lex: Lexicon): boolean {
	const readCore = parts(list[0].text).core;
	if (c.kind !== "unit" || c === list[0] || lex.unit(foldKey(readCore))?.includes(readCore)) return false;
	const s = (r: Reading) => r.fit! - r.cost;
	const core = parts(c.text).core;
	// A unit with a slash: any other that measures something else or has another prefix on either side (µg/mL, mg/mL).
	if (core.includes("/")) return list.some((r) => r !== c && r.kind === "unit" && unitSense(parts(r.text).core) !== unitSense(core) && s(c) - s(r) < PREFIX_TIE);
	const base = unitBase(core);
	if (!base) return false;
	return list.some((r) => r !== c && r.kind === "unit" && unitBase(parts(r.text).core) === base && parts(r.text).core[0] !== parts(c.text).core[0] && s(c) - s(r) < PREFIX_TIE);
}

/** A word as the line search sees it: what was read, its scored readings, the first recognized word it covers and how many. */
interface Piece {
	word: ReadWord;
	list: Reading[];
	start: number;
	covers: number;
}

const bestScore = (rs: Reading[]) => Math.max(...rs.map((r) => r.fit! - r.cost));

/**
 * Re-join words the model split with a stray space ("w as", "ne gative"): two
 * letter runs where at least one is no word and the joined run is a dictionary
 * word that explains the ink better than the two pieces do. Two real words are
 * never joined, nor a run of wave letters after a word or of two or more before
 * one (often a scribble beside it), nor a unit after its number ("1 g at"),
 * nor words in two table cells.
 */
function joinSplitWords(pieces: Piece[], post: Posteriors, lex: Lexicon, cuts: Set<number>, cell: boolean): void {
	const known = (p: Piece) => p.list[0].cost <= LEVEL_RARE;
	for (let i = 1; i < pieces.length; i++) {
		const a = pieces[i - 1], b = pieces[i];
		if (cuts.has(b.start)) continue;
		if (!/^\p{L}+$/u.test(a.word.text) || !/^\p{L}+[.,;:!?]?$/u.test(b.word.text) || (known(a) && known(b))) continue;
		if (WAVES.test(parts(b.word.text).core) || (a.word.text.length >= 2 && WAVES.test(a.word.text))) continue;
		if (i >= 2 && pieces[i - 2].list[0].kind === "number" && lex.unit(foldKey(a.word.text))) continue;
		const word: ReadWord = {
			text: a.word.text + b.word.text,
			probs: [...a.word.probs, ...b.word.probs],
			spans: [...a.word.spans, ...b.word.spans],
			t0: a.word.t0,
			t1: b.word.t1,
		};
		const ws = pieces.map((q) => q.word);
		const list = readings(word, placeOf(ws, i - 1, (k) => cuts.has(pieces[k].start), cell, i), post, lex);
		const asWord = list.filter((r, k) => r.kind === "word" || (k === 0 && r.cost <= LEVEL_RARE));
		if (!asWord.length || bestScore(asWord) - STRAY_SPACE_COST <= bestScore(a.list) + bestScore(b.list)) continue;
		pieces.splice(i - 1, 2, { word, list, start: a.start, covers: a.covers + b.covers });
		i--;
	}
}

/**
 * The words that start a new table cell, from break positions given as
 * fractions of the line's ink width: each break goes to the word boundary
 * nearest to it, measured in the model's frames from the first character to
 * the last.
 */
function cellCuts(words: ReadWord[], breaks: number[] | undefined): Set<number> {
	const cuts = new Set<number>();
	if (!breaks?.length || words.length < 2) return cuts;
	const first = words[0].spans[0][0], lastWord = words[words.length - 1], last = lastWord.spans[lastWord.spans.length - 1][1];
	for (const f of breaks) {
		if (!(f > 0 && f < 1)) continue;
		const t = first + f * (last - first);
		let best = 1, dist = Infinity;
		for (let i = 1; i < words.length; i++) {
			const prev = words[i - 1].spans[words[i - 1].spans.length - 1][1];
			const d = Math.abs((prev + words[i].spans[0][0]) / 2 - t);
			if (d < dist) { dist = d; best = i; }
		}
		cuts.add(best);
	}
	return cuts;
}

/**
 * Where word i of a line stands (see Place): `cut(k)` is true when word k
 * starts a new table cell; `last` is the index of the last word word i covers
 * (more than i for a re-joined word).
 */
function placeOf(ws: ReadWord[], i: number, cut: (k: number) => boolean, cell: boolean, last = i): Place {
	const prev = i > 0 && !cut(i) ? ws[i - 1] : undefined;
	return {
		prev,
		prev2: prev && i > 1 && !cut(i - 1) ? ws[i - 2] : undefined,
		next: last + 1 < ws.length && !cut(last + 1) ? ws[last + 1] : undefined,
		before: ws[i - 1],
		after: ws[last + 1],
		last: last === ws.length - 1,
		start: i === 0,
		cell,
	};
}

/**
 * Correct one line of recognized words. Returns the corrected words, each with
 * how many recognized words it covers (more than one when a split word was
 * re-joined); a word may become "[?]" when it is illegible junk. `trace` sees
 * every word's scored readings, for debugging; `opts` says when the line is a
 * table row (see CorrectOptions).
 */
export function correctWords(
	words: ReadWord[],
	post: Posteriors,
	lex: Lexicon = defaultLexicon(),
	trace?: (w: ReadWord, r: Reading[]) => void,
	opts: CorrectOptions = {}
): { text: string; covers: number }[] {
	if (!words.length) return [];
	const wordCuts = cellCuts(words, opts.breaks);
	const cut = (k: number) => wordCuts.has(k);
	const pieces: Piece[] = words.map((word, i) => ({ word, list: readings(word, placeOf(words, i, cut, !!opts.cell), post, lex), start: i, covers: 1 }));
	joinSplitWords(pieces, post, lex, wordCuts, !!opts.cell);
	if (trace) for (const p of pieces) trace(p.word, p.list);
	const cuts = new Set(pieces.map((p, i) => (wordCuts.has(p.start) ? i : -1)).filter((i) => i > 0));
	const out: { text: string; covers: number }[] = [];
	bestPath(pieces.map((p) => p.list), cuts).forEach((c, i) => {
		const { word, list, covers } = pieces[i];
		const chosen = prefixInDoubt(c, list, lex) ? list[0] : c;
		const prev = opts.cell || cuts.has(i) ? undefined : out[i - 1]?.text;
		const text = illegible(word, chosen, list[0]) ? "[?]" : midSentenceCase(chosen.text, word, prev, post, lex);
		out.push({ text, covers });
	});
	return out;
}
