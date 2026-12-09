/** x, y in logical units; pressure 0..1 */
export type Point = [number, number, number];

export type InkTool = "pen" | "highlighter";
export type Tool = InkTool | "eraser" | "lasso";
export type InkType = "writing" | "drawing";

/** Strokes are treated as immutable once committed (undo snapshots hold references). */
export interface Stroke {
	tool: InkTool;
	/** CSS color, or "auto" for the theme's text color */
	color: string;
	size: number;
	points: Point[];
	/** true when input had no real pressure (mouse, finger) */
	sim?: boolean;
}

export interface InkDoc {
	version: 1;
	type: InkType;
	/** Writing: fixed logical page width/height. Drawing: unused for layout. */
	width: number;
	height: number;
	strokes: Stroke[];
	/** Drawing only: viewport and embed height in CSS px */
	view?: { x: number; y: number; zoom: number };
	embedHeight?: number;
	transcript?: string;
	transcriptHash?: string;
}

export const BLOCK: Record<InkType, string> = {
	writing: "quill-writing",
	drawing: "quill-drawing",
};

/** Code block names used before the rename to Quill; still rendered. */
export const LEGACY_BLOCK: Record<InkType, string> = {
	writing: "quillmark-writing",
	drawing: "quillmark-drawing",
};

export const LINE_H = 50;
export const WRITING_W = 800;
export const MIN_LINES = 4;
