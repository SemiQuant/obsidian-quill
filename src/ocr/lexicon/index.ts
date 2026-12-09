/**
 * Word lookup for post-recognition correction: a general English list (SCOWL,
 * levels by commonness) plus lab words, acronyms and units. Words are looked up
 * by a folded key (lower case, look-alike letters merged) so a misread case or
 * a Greek look-alike still finds them. Pure data + code, no DOM.
 */
import { ENGLISH_LEVELS, ENGLISH_UPPER } from "./english";
import { ABBREVIATIONS, LAB_TERMS, LAB_WORDS, UNITS } from "./lab";
export { DRUGS, UNIT_BASES } from "./lab";

export interface Entry {
	/** Spellings that share this key: a plain word ("cap") and/or a term with capitals ("CAP"). */
	forms: string[];
	/** Prior cost in nats: 0 for the most common words, higher for rarer ones. */
	cost: number;
}

/** Prior cost by SCOWL level (10, 20, 35, 40): each level is roughly 2-3x rarer than the one before. */
const LEVEL_COST = [0, 0.5, 1, 1.5];
const UPPER_COST = 1.5;
const LAB_COST = 0.5;
const ABBREVIATION_COST = 1.5;

/** Letters that are drawn the same in Greek and Latin, plus micro sign variants, folded for lookup. */
const LOOKALIKE: Record<string, string> = { "μ": "µ", "ρ": "p", "α": "a", "ν": "v", "ι": "i", "κ": "k", "ο": "o", "τ": "t", "χ": "x", "ε": "e", "∈": "e", "γ": "y", "ω": "w", "ℓ": "l" };

/** Lookup key: lower case with look-alike letters merged. */
export function foldKey(s: string): string {
	let out = "";
	for (const ch of s.toLowerCase()) out += LOOKALIKE[ch] ?? ch;
	return out;
}

/**
 * Replace Greek look-alikes in a word that is otherwise Latin ("reαds", "ρ4", "μL"):
 * the model mixes scripts, a writer does not. Words that are all Greek (β, Δ) are left alone.
 */
export function latinize(s: string): string {
	if (!/[A-Za-z0-9]/.test(s)) return s;
	let out = "";
	for (const ch of s) out += LOOKALIKE[ch] ?? ch;
	return out;
}

function decodeFrontCoded(s: string): string[] {
	const out: string[] = [];
	let prev = "";
	let i = 0;
	while (i < s.length) {
		const k = parseInt(s[i], 36);
		let j = i + 1;
		while (j < s.length && !/[0-9A-Z]/.test(s[j])) j++;
		prev = prev.slice(0, k) + s.slice(i + 1, j);
		out.push(prev);
		i = j;
	}
	return out;
}

/** Bounded Levenshtein distance: returns max + 1 as soon as the distance must exceed max. */
export function editDistance(a: string, b: string, max: number): number {
	if (Math.abs(a.length - b.length) > max) return max + 1;
	let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		let rowMin = i;
		for (let j = 1; j <= b.length; j++) {
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
			if (cur[j] < rowMin) rowMin = cur[j];
		}
		if (rowMin > max) return max + 1;
		prev = cur;
	}
	return prev[b.length];
}

export class Lexicon {
	private words = new Map<string, Entry>();
	private sorted: string[] | null = null; // keys in order, built on first search
	private shared: Uint8Array = new Uint8Array(0); // leading letters each sorted key shares with the one before
	private units = new Map<string, string[]>();
	private unitOrder = new Map<string, number>();
	private tails: Map<string, string[]> | null = null; // terms by their spelling after the first character, built on first use

	/** Add a spelling with a prior cost; the cheapest cost for a key wins. */
	add(form: string, cost: number): void {
		const key = foldKey(form);
		const e = this.words.get(key);
		this.tails = null;
		this.withDigits = null;
		if (!e) {
			this.words.set(key, { forms: [form], cost });
			this.sorted = null;
			return;
		}
		if (!e.forms.includes(form)) e.forms.push(form);
		e.cost = Math.min(e.cost, cost);
	}

	/** Units are kept apart: they only make sense right after a number. Add the most common first. */
	addUnit(form: string): void {
		const key = foldKey(form);
		const list = this.units.get(key) ?? [];
		if (!list.includes(form)) list.push(form);
		this.units.set(key, list);
		this.slashed = null;
		if (!this.unitOrder.has(form)) this.unitOrder.set(form, this.unitOrder.size);
	}

	/** Place of a unit in the list, 0 = most common. */
	unitRank(form: string): number {
		return this.unitOrder.get(form) ?? this.unitOrder.size;
	}

	lookup(key: string): Entry | undefined {
		return this.words.get(key);
	}

	unit(key: string): string[] | undefined {
		return this.units.get(key);
	}

	/**
	 * Keys within edit distance maxDist of key (key itself included when present).
	 * Walks the sorted keys as an implicit trie: words that share a prefix share
	 * the edit-distance rows for it, and once a prefix is already more than
	 * maxDist away every word starting with it is skipped.
	 */
	near(key: string, maxDist: number): string[] {
		const keys = this.sortedKeys();
		const n = key.length;
		const rows: Int32Array[] = [Int32Array.from({ length: n + 1 }, (_, j) => j)];
		const out: string[] = [];
		let deadAt = Infinity; // depth of a prefix known to be too far away
		for (let i = 0; i < keys.length; i++) {
			const w = keys[i], k = this.shared[i];
			if (k >= deadAt) continue;
			deadAt = Infinity;
			for (let d = k + 1; d <= w.length && deadAt === Infinity; d++) {
				const prev = rows[d - 1], cur = (rows[d] ??= new Int32Array(n + 1));
				cur[0] = d;
				let min = d;
				for (let j = 1; j <= n; j++) {
					cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (w.charCodeAt(d - 1) === key.charCodeAt(j - 1) ? 0 : 1));
					if (cur[j] < min) min = cur[j];
				}
				if (min > maxDist) deadAt = d;
			}
			if (deadAt === Infinity && rows[w.length][n] <= maxDist) out.push(w);
		}
		return out;
	}

	private sortedKeys(): string[] {
		if (this.sorted) return this.sorted;
		const keys = [...this.words.keys()].sort();
		this.shared = new Uint8Array(keys.length);
		keys.forEach((w, i) => {
			const p = keys[i - 1] ?? "";
			let k = 0;
			while (k < w.length && k < p.length && k < 255 && w[k] === p[k]) k++;
			this.shared[i] = k;
		});
		return (this.sorted = keys);
	}

	/** Unit keys within edit distance maxDist. */
	nearUnits(key: string, maxDist: number): string[] {
		return [...this.units.keys()].filter((u) => editDistance(key, u, maxDist) <= maxDist);
	}

	/** Units written with a slash (µg/mL, CFU/mL), in their canonical spelling. */
	slashUnits(): string[] {
		return (this.slashed ??= [...this.unitOrder.keys()].filter((u) => u.includes("/")));
	}
	private slashed: string[] | null = null;

	/**
	 * Terms of four or more characters spelled with both letters and digits
	 * (IS6110, MPT64, OD600), for telling a misread name from a number.
	 */
	digitTerms(): string[] {
		if (!this.withDigits) {
			const out = new Set<string>();
			for (const e of this.words.values()) for (const f of e.forms) if (f.length >= 4 && /\d/.test(f) && /\p{L}/u.test(f)) out.add(f);
			this.withDigits = [...out];
		}
		return this.withDigits;
	}
	private withDigits: string[] | null = null;

	/**
	 * Acronyms and terms of four or more characters (qPCR, MGIT) whose spelling
	 * after the first character folds to `tail` ("pcr" finds qPCR): for reading a
	 * term whose first letter the model could not make out.
	 */
	termsEndingIn(tail: string): string[] {
		if (!this.tails) {
			this.tails = new Map();
			for (const e of this.words.values())
				for (const f of e.forms) {
					if (f.length < 4 || !/\p{Lu}/u.test(f.slice(1))) continue;
					const k = foldKey(f.slice(1));
					this.tails.set(k, [...(this.tails.get(k) ?? []), f]);
				}
		}
		return this.tails.get(tail) ?? [];
	}
}

let shared: Lexicon | null = null;

/** The built-in lexicon (built once, on first use: about 45k words). */
export function defaultLexicon(): Lexicon {
	if (shared) return shared;
	const lex = new Lexicon();
	ENGLISH_LEVELS.forEach((level, i) => {
		for (const w of decodeFrontCoded(level)) lex.add(w, LEVEL_COST[i]);
	});
	for (const w of ENGLISH_UPPER.split(" ")) lex.add(w, UPPER_COST);
	for (const w of ["a", "I"]) lex.add(w, 0); // the one-letter words the list leaves out
	for (const w of LAB_WORDS) lex.add(w, LAB_COST);
	for (const w of LAB_TERMS) lex.add(w, LAB_COST);
	for (const w of ABBREVIATIONS) lex.add(w, ABBREVIATION_COST);
	for (const u of UNITS) lex.addUnit(u);
	shared = lex;
	return lex;
}
