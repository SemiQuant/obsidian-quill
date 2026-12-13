import { getStroke } from "perfect-freehand";
import { Stroke } from "./types";

const pathCache = new WeakMap<Stroke, string>();

function outline(s: Stroke, fast = false): number[][] {
	const hl = s.tool === "highlighter";
	return getStroke(s.points, {
		size: s.size,
		thinning: hl ? 0 : 0.6,
		smoothing: 0.5,
		// streamline pulls the drawn line behind the pen tip; fast (e-ink) live ink skips it
		streamline: fast ? 0 : 0.45,
		simulatePressure: !hl && !!s.sim,
		start: { taper: 0, cap: true },
		end: { taper: 0, cap: true },
		last: true,
	});
}

function toSvgPath(pts: number[][]): string {
	if (!pts.length) return "";
	const r = (n: number) => Math.round(n * 100) / 100;
	let d = `M${r(pts[0][0])},${r(pts[0][1])}Q`;
	for (let i = 0; i < pts.length; i++) {
		const [x0, y0] = pts[i];
		const [x1, y1] = pts[(i + 1) % pts.length];
		d += `${r(x0)},${r(y0)} ${r((x0 + x1) / 2)},${r((y0 + y1) / 2)} `;
	}
	return d.trim() + "Z";
}

/**
 * SVG path data for a committed stroke (cached). Pass live=true for a stroke still being drawn,
 * and fast=true to draw it without trailing smoothing (e-ink).
 */
export function strokePath(s: Stroke, live = false, fast = false): string {
	if (live) return toSvgPath(outline(s, fast));
	let d = pathCache.get(s);
	if (d === undefined) {
		d = toSvgPath(outline(s));
		pathCache.set(s, d);
	}
	return d;
}

export interface Box { x: number; y: number; w: number; h: number }

export function strokesBounds(strokes: Iterable<Stroke>): Box | null {
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const s of strokes) {
		const pad = s.size / 2;
		for (const [x, y] of s.points) {
			minX = Math.min(minX, x - pad);
			minY = Math.min(minY, y - pad);
			maxX = Math.max(maxX, x + pad);
			maxY = Math.max(maxY, y + pad);
		}
	}
	if (minX === Infinity) return null;
	return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

export function translateStroke(s: Stroke, dx: number, dy: number): Stroke {
	return { ...s, points: s.points.map(([x, y, p]) => [x + dx, y + dy, p]) };
}

export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax, dy = by - ay;
	const len2 = dx * dx + dy * dy;
	let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
	t = Math.max(0, Math.min(1, t));
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function pointInPolygon(x: number, y: number, poly: [number, number][]): boolean {
	let inside = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [xi, yi] = poly[i], [xj, yj] = poly[j];
		if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

/** FNV-1a hash of the stroke data, used to skip re-converting unchanged ink. */
export function hashStrokes(strokes: Stroke[]): string {
	const str = JSON.stringify(strokes.map((s) => [s.tool, s.color, s.size, s.points]));
	let h = 0x811c9dc5;
	for (let i = 0; i < str.length; i++) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16);
}
