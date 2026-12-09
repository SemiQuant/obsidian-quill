import { strokePath, strokesBounds } from "./stroke";
import { InkDoc, InkType, LINE_H, MIN_LINES, WRITING_W } from "./types";

const CDATA_END = "]]>";
const CDATA_SPLIT = "]]]]><![CDATA[>";

export function emptyDoc(type: InkType): InkDoc {
	return type === "writing"
		? { version: 1, type, width: WRITING_W, height: LINE_H * (MIN_LINES + 1), strokes: [] }
		: { version: 1, type, width: 800, height: 400, strokes: [], view: { x: 0, y: 0, zoom: 1 }, embedHeight: 400 };
}

function esc(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * SVG file: visible paths (so the file previews anywhere) plus the editable
 * stroke data as JSON inside <metadata>.
 */
export function serialize(doc: InkDoc): string {
	const compact: InkDoc = {
		...doc,
		strokes: doc.strokes.map((s) => ({
			...s,
			points: s.points.map(([x, y, p]) => [r2(x), r2(y), Math.round(p * 1000) / 1000]),
		})),
	};
	let vb: { x: number; y: number; w: number; h: number };
	if (doc.type === "writing") {
		vb = { x: 0, y: 0, w: doc.width, h: doc.height };
	} else {
		const b = strokesBounds(doc.strokes);
		vb = b ? { x: b.x - 20, y: b.y - 20, w: b.w + 40, h: b.h + 40 } : { x: 0, y: 0, w: 400, h: 200 };
	}
	const json = JSON.stringify(compact).split(CDATA_END).join(CDATA_SPLIT);
	const ordered = [...doc.strokes].sort((a, b) => (a.tool === b.tool ? 0 : a.tool === "highlighter" ? -1 : 1));
	const paths = ordered
		.map((s) => {
			const fill = s.color === "auto" ? "#000000" : s.color;
			const op = s.tool === "highlighter" ? ' fill-opacity="0.35"' : "";
			return `<path d="${strokePath(s)}" fill="${fill}"${op}/>`;
		})
		.join("\n");
	const transcript = doc.transcript ? `<transcript>${esc(doc.transcript)}</transcript>` : "";
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${r2(vb.w)}" height="${r2(vb.h)}" viewBox="${r2(vb.x)} ${r2(vb.y)} ${r2(vb.w)} ${r2(vb.h)}">`,
		`<metadata><quill version="1" type="${doc.type}"><data><![CDATA[${json}]]></data>${transcript}</quill></metadata>`,
		`<g>`,
		paths,
		`</g>`,
		`</svg>`,
		"",
	].join("\n");
}

export function parse(text: string): InkDoc {
	const open = "<data><![CDATA[";
	const start = text.indexOf(open);
	const end = start < 0 ? -1 : text.indexOf("]]></data>", start);
	if (start < 0 || end < 0) throw new Error("Not a Quill file (no stroke data found)");
	const json = text.slice(start + open.length, end).split(CDATA_SPLIT).join(CDATA_END);
	const doc = JSON.parse(json) as InkDoc;
	if (!Array.isArray(doc.strokes)) throw new Error("Invalid Quill file");
	return doc;
}
