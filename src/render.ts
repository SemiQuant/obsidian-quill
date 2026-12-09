import { strokePath, strokesBounds } from "./stroke";
import { Stroke } from "./types";

/** Render ink black-on-white, cropped to content, for the vision model. Returns base64 PNG. */
export function renderPng(strokes: Stroke[]): string {
	const b = strokesBounds(strokes);
	if (!b) throw new Error("Nothing to convert");
	const pad = 24;
	const w = b.w + pad * 2, h = b.h + pad * 2;
	// Aim for ~1600px on the long edge, never more than 3x or past 2400px.
	const scale = Math.min(3, 1600 / Math.max(w, h), 2400 / Math.max(w, h));
	const c = document.createElement("canvas");
	c.width = Math.max(1, Math.round(w * scale));
	c.height = Math.max(1, Math.round(h * scale));
	const ctx = c.getContext("2d")!;
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, c.width, c.height);
	ctx.setTransform(scale, 0, 0, scale, (pad - b.x) * scale, (pad - b.y) * scale);
	for (const pass of ["highlighter", "pen"] as const) {
		for (const s of strokes) {
			if (s.tool !== pass) continue;
			ctx.globalAlpha = s.tool === "highlighter" ? 0.35 : 1;
			ctx.fillStyle = s.color === "auto" ? "#000000" : s.color;
			ctx.fill(new Path2D(strokePath(s)));
		}
	}
	return c.toDataURL("image/png").split(",")[1];
}
