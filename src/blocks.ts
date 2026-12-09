/** Pure text helpers (no Obsidian imports) so they can be unit-tested in Node. */

export interface BlockRef {
	type: "writing" | "drawing";
	file: string;
	start: number; // line of opening fence
	end: number; // line of closing fence
}

export const OUT_END = "%% /quill-output %%";
export const outStart = (file: string) => `%% quill-output: ${file} %%`;
// Blocks and outputs written before the rename to Quill.
const LEGACY_END = "%% /quillmark-output %%";
const legacyStart = (file: string) => `%% quillmark-output: ${file} %%`;

export function findBlocks(text: string): BlockRef[] {
	const lines = text.split("\n");
	const out: BlockRef[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = lines[i].match(/^\s*(`{3,}|~{3,})\s*(?:quill|quillmark)-(writing|drawing)\s*$/);
		if (!m) continue;
		const fenceChar = m[1][0];
		let file = "";
		let j = i + 1;
		for (; j < lines.length; j++) {
			const t = lines[j].trim();
			if (t.length >= 3 && t.split("").every((ch) => ch === fenceChar)) break;
			const f = t.match(/^file:\s*(.+)$/);
			if (f) file = f[1].trim();
		}
		out.push({ type: m[2] as BlockRef["type"], file, start: i, end: Math.min(j, lines.length - 1) });
		i = j;
	}
	return out;
}

export interface TextEdit {
	from: number;
	to: number;
	insert: string;
}

/** Where to put converted Markdown for the block referencing `file`. */
export function computeEdit(text: string, file: string, md: string, mode: "below" | "replace"): TextEdit | null {
	const block = findBlocks(text).find((b) => b.file === file);
	if (!block) return null;
	const lines = text.split("\n");
	const offs: number[] = [];
	let o = 0;
	for (const l of lines) {
		offs.push(o);
		o += l.length + 1;
	}
	const lineEnd = (i: number) => offs[i] + lines[i].length;

	if (mode === "replace") return { from: offs[block.start], to: lineEnd(block.end), insert: md };

	const start = outStart(file);
	const wrapped = `${start}\n\n${md}\n\n${OUT_END}`;
	let k = block.end + 1;
	while (k < lines.length && k <= block.end + 2 && lines[k].trim() === "") k++;
	if (k < lines.length && (lines[k].trim() === start || lines[k].trim() === legacyStart(file))) {
		let e = k + 1;
		while (e < lines.length && lines[e].trim() !== OUT_END && lines[e].trim() !== LEGACY_END) e++;
		if (e < lines.length) return { from: offs[k], to: lineEnd(e), insert: wrapped };
	}
	return { from: lineEnd(block.end), to: lineEnd(block.end), insert: `\n${wrapped}` };
}
