import { FingerScroll } from "./fingerScroll";
import { distToSegment, pointInPolygon, strokePath, strokesBounds, translateStroke, Box } from "./stroke";
import { InkDoc, InkTool, LINE_H, MIN_LINES, Stroke, Tool } from "./types";

export interface CanvasOptions {
	penOnly: boolean;
	bufferLines: number;
	/** E-ink: live ink follows the pen tip with no smoothing lag, plus predicted points */
	eInk: boolean;
	/** Strokes changed (debounced save + undo-worthy) */
	onChange: () => void;
	/** Viewport or embed size changed (save, no undo) */
	onViewChange: () => void;
}

type Mode = "draw" | "erase" | "lasso" | "move" | null;

/**
 * Two stacked canvases: "base" holds committed ink, "wet" holds the stroke in
 * progress, the lasso and the selection box. Pointer input goes to "wet".
 */
export class InkCanvas {
	readonly el: HTMLElement;
	private base: HTMLCanvasElement;
	private wet: HTMLCanvasElement;
	private bctx: CanvasRenderingContext2D;
	private wctx: CanvasRenderingContext2D;
	private ro: ResizeObserver;

	tool: Tool = "pen";
	style: Record<InkTool, { color: string; size: number }>;
	locked = true;
	selection = new Set<Stroke>();

	private undoStack: Stroke[][] = [];
	private redoStack: Stroke[][] = [];
	private mode: Mode = null;
	private activeId: number | null = null;
	private activeType = "";
	private lastClient: { x: number; y: number } | null = null;
	private current: Stroke | null = null;
	/** Predicted pen points drawn ahead of the live stroke (e-ink), never saved */
	private predicted: [number, number, number][] = [];
	private lasso: [number, number][] = [];
	private moveStart: [number, number] = [0, 0];
	private moveDelta: [number, number] = [0, 0];
	private erasedAny = false;
	private touches = new Map<number, { x: number; y: number }>();
	private panPrev: { cx: number; cy: number; dist: number; n: number } | null = null;
	// With "Pen only" on a writing page, a finger scrolls the note (see FingerScroll).
	private scroll: FingerScroll;

	private dpr = 1;
	private scale = 1;
	private cssW = 0;
	private textColor = "#000";
	private lineColor = "#ccc";
	private accent = "#7f6df2";

	constructor(parent: HTMLElement, public doc: InkDoc, private opts: CanvasOptions, style: InkCanvas["style"]) {
		this.style = style;
		this.el = parent.createDiv({ cls: "quill-canvas" });
		this.base = this.el.createEl("canvas", { cls: "quill-base" });
		this.wet = this.el.createEl("canvas", { cls: "quill-wet" });
		this.bctx = this.base.getContext("2d")!;
		this.wctx = this.wet.getContext("2d")!;

		const w = this.wet;
		w.addEventListener("pointerdown", this.onDown);
		w.addEventListener("pointermove", this.onMove);
		w.addEventListener("pointerup", this.onUp);
		w.addEventListener("pointercancel", this.onUp);
		w.addEventListener("wheel", this.onWheel, { passive: false });
		// A pen's side button reads as a right click: no context menu while writing.
		w.addEventListener("contextmenu", (e) => {
			if (!this.locked) e.preventDefault();
		});
		// iPad: the block sits inside the note's editable text, so unless its touches are cancelled
		// Scribble takes the Apple Pencil (its own gray ink, a pause after each stroke, the writing
		// turned into typed text) and the Paste / Select menu pops up. Cancelling the touches leaves
		// the pointer events Quill draws with; finger scrolling is done by FingerScroll.
		const block = (e: TouchEvent) => {
			if (!e.cancelable) return;
			if (!this.locked) return e.preventDefault();
			// Locked: fingers scroll the note as usual, but an Apple Pencil touch must not place the caret or
			// start Scribble here either. The embed opens the block on the pen's pointerup instead (onTap).
			for (const t of Array.from(e.changedTouches))
				if ((t as Touch & { touchType?: string }).touchType === "stylus") return e.preventDefault();
		};
		for (const t of ["touchstart", "touchmove", "touchend"] as const) this.el.addEventListener(t, block, { passive: false });
		this.scroll = new FingerScroll(this.el);

		this.ro = new ResizeObserver(() => {
			if (this.el.clientWidth && this.el.clientWidth !== this.cssW) this.layout();
		});
		this.ro.observe(this.el);
		this.updateTouchAction();
	}

	destroy() {
		this.ro.disconnect();
		this.scroll.stop();
	}

	setOptions(opts: Partial<CanvasOptions>) {
		Object.assign(this.opts, opts);
		this.updateTouchAction();
	}

	setLocked(locked: boolean) {
		this.locked = locked;
		this.selection.clear();
		this.mode = null;
		this.current = null;
		this.updateTouchAction();
		this.redrawBase();
		this.redrawWet();
	}

	/**
	 * Locked: the browser scrolls as usual. Unlocked: all touch input is ours, so a
	 * pen never scrolls the note (iPad and Android alike); fingers scroll it
	 * through FingerScroll on writing pages, and pan the canvas on drawing pages.
	 */
	private updateTouchAction() {
		this.wet.style.touchAction = this.locked ? "auto" : "none";
	}

	private get view() {
		if (!this.doc.view) this.doc.view = { x: 0, y: 0, zoom: 1 };
		return this.doc.view;
	}

	/** CSS px per logical unit */
	private get k() {
		return this.doc.type === "writing" ? this.scale : this.view.zoom;
	}

	layout() {
		const w = this.el.clientWidth;
		if (!w) return;
		this.cssW = w;
		this.dpr = window.devicePixelRatio || 1;
		let h: number;
		if (this.doc.type === "writing") {
			this.scale = w / this.doc.width;
			h = this.doc.height * this.scale;
		} else {
			h = this.doc.embedHeight ?? 400;
		}
		for (const c of [this.base, this.wet]) {
			c.style.width = `${w}px`;
			c.style.height = `${h}px`;
			c.width = Math.round(w * this.dpr);
			c.height = Math.round(h * this.dpr);
		}
		this.el.style.height = `${h}px`;
		const cs = getComputedStyle(this.el);
		this.textColor = cs.getPropertyValue("--text-normal").trim() || "#000";
		this.lineColor = cs.getPropertyValue("--background-modifier-border").trim() || "#ccc";
		this.accent = cs.getPropertyValue("--interactive-accent").trim() || "#7f6df2";
		this.redrawBase();
		this.redrawWet();
	}

	/** Re-read theme colors (e.g. after switching light/dark). */
	refreshTheme() {
		this.cssW = 0;
		this.layout();
	}

	private applyTransform(ctx: CanvasRenderingContext2D) {
		const d = this.dpr;
		if (this.doc.type === "writing") {
			const s = d * this.scale;
			ctx.setTransform(s, 0, 0, s, 0, 0);
		} else {
			const z = this.view.zoom * d;
			ctx.setTransform(z, 0, 0, z, -this.view.x * z, -this.view.y * z);
		}
	}

	private resolve(color: string) {
		return color === "auto" ? this.textColor : color;
	}

	private drawStroke(ctx: CanvasRenderingContext2D, s: Stroke, live = false) {
		ctx.globalAlpha = s.tool === "highlighter" ? 0.35 : 1;
		ctx.fillStyle = this.resolve(s.color);
		ctx.fill(new Path2D(strokePath(s, live, live && this.opts.eInk)));
		ctx.globalAlpha = 1;
	}

	redrawBase() {
		const ctx = this.bctx;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.base.width, this.base.height);
		this.applyTransform(ctx);
		if (this.doc.type === "writing") {
			ctx.strokeStyle = this.lineColor;
			ctx.lineWidth = 1 / this.scale;
			ctx.beginPath();
			for (let y = LINE_H; y < this.doc.height; y += LINE_H) {
				ctx.moveTo(0, y);
				ctx.lineTo(this.doc.width, y);
			}
			ctx.stroke();
		}
		const hide = this.mode === "move" ? this.selection : null;
		for (const pass of ["highlighter", "pen"] as const) {
			for (const s of this.doc.strokes) {
				if (s.tool === pass && !hide?.has(s)) this.drawStroke(ctx, s);
			}
		}
	}

	private redrawWet() {
		const ctx = this.wctx;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.wet.width, this.wet.height);
		this.applyTransform(ctx);
		const lw = 1.5 / this.k;
		if (this.current) {
			const s = this.predicted.length ? { ...this.current, points: [...this.current.points, ...this.predicted] } : this.current;
			this.drawStroke(ctx, s, true);
		}
		if (this.lasso.length > 1) {
			ctx.strokeStyle = this.accent;
			ctx.lineWidth = lw;
			ctx.setLineDash([6 / this.k, 4 / this.k]);
			ctx.beginPath();
			ctx.moveTo(...this.lasso[0]);
			for (const p of this.lasso) ctx.lineTo(...p);
			ctx.stroke();
			ctx.setLineDash([]);
		}
		if (this.selection.size) {
			const [dx, dy] = this.mode === "move" ? this.moveDelta : [0, 0];
			if (this.mode === "move") {
				ctx.save();
				ctx.translate(dx, dy);
				for (const s of this.selection) this.drawStroke(ctx, s);
				ctx.restore();
			}
			const b = this.selectionBox();
			if (b) {
				ctx.strokeStyle = this.accent;
				ctx.lineWidth = lw;
				ctx.setLineDash([6 / this.k, 4 / this.k]);
				ctx.strokeRect(b.x + dx, b.y + dy, b.w, b.h);
				ctx.setLineDash([]);
			}
		}
	}

	private selectionBox(): Box | null {
		const b = strokesBounds(this.selection);
		if (!b) return null;
		const pad = 8 / this.k;
		return { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
	}

	private toLogical(e: PointerEvent, r = this.wet.getBoundingClientRect()): [number, number, number] {
		const sx = e.clientX - r.left;
		const sy = e.clientY - r.top;
		const p = e.pointerType === "pen" ? e.pressure || 0.5 : 0.5;
		if (this.doc.type === "writing") return [sx / this.scale, sy / this.scale, p];
		const v = this.view;
		return [sx / v.zoom + v.x, sy / v.zoom + v.y, p];
	}

	// ---------- pointer input ----------

	private capture(id: number) {
		try {
			this.wet.setPointerCapture(id);
		} catch {
			// pointer already gone (e.g. lifted before capture); nothing to capture
		}
	}

	private onDown = (e: PointerEvent) => {
		if (this.locked) return;
		e.stopPropagation();
		this.scroll.stop();
		const touch = e.pointerType === "touch";

		// A second finger while a finger stroke is in progress: switch to pan/pinch.
		if (touch && this.activeId !== null && this.activeType === "touch" && this.doc.type === "drawing") {
			if (this.lastClient) this.touches.set(this.activeId, this.lastClient);
			this.activeId = null;
			this.current = null;
			this.mode = null;
			this.lasso = [];
			this.redrawWet();
		}

		if (touch && (this.opts.penOnly || this.touches.size || this.activeId !== null)) {
			e.preventDefault();
			this.capture(e.pointerId);
			if (this.doc.type === "drawing") {
				this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
				this.panPrev = null;
			} else if (!this.scroll.active) {
				this.scroll.start(e); // writing: the finger scrolls the note
			}
			return;
		}
		if (e.pointerType === "mouse" && e.button === 1 && this.doc.type === "drawing") {
			e.preventDefault();
			this.capture(e.pointerId);
			this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
			this.panPrev = null;
			return;
		}
		if (this.activeId !== null) return;
		if (e.pointerType === "mouse" && e.button !== 0) return;

		e.preventDefault();
		this.capture(e.pointerId);
		this.activeId = e.pointerId;
		this.activeType = e.pointerType;
		this.lastClient = { x: e.clientX, y: e.clientY };
		const [x, y, p] = this.toLogical(e);

		// A pen's eraser end (buttons bit 32) or side button (bit 2, e.g. the S Pen's) erases.
		const tool: Tool = e.pointerType === "pen" && e.buttons & (32 | 2) ? "eraser" : this.tool;

		if (tool === "pen" || tool === "highlighter") {
			const st = this.style[tool];
			this.mode = "draw";
			this.current = {
				tool,
				color: st.color,
				size: st.size,
				points: [[x, y, p]],
				...(e.pointerType !== "pen" ? { sim: true } : {}),
			};
			if (this.selection.size) {
				this.selection.clear();
			}
		} else if (tool === "eraser") {
			this.mode = "erase";
			this.pushUndo();
			this.erasedAny = false;
			this.eraseAt(x, y);
		} else {
			const b = this.selection.size ? this.selectionBox() : null;
			if (b && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
				this.mode = "move";
				this.moveStart = [x, y];
				this.moveDelta = [0, 0];
				this.redrawBase();
			} else {
				this.mode = "lasso";
				this.selection.clear();
				this.lasso = [[x, y]];
			}
		}
		this.redrawWet();
	};

	private onMove = (e: PointerEvent) => {
		if (this.scroll.move(e)) return;
		if (this.touches.has(e.pointerId)) {
			this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
			this.handlePan();
			return;
		}
		if (e.pointerId !== this.activeId || !this.mode) return;
		this.lastClient = { x: e.clientX, y: e.clientY };
		const coalesced = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
		const events = coalesced.length ? coalesced : [e];
		const r = this.wet.getBoundingClientRect();
		for (const ev of events) {
			const [x, y, p] = this.toLogical(ev, r);
			if (this.mode === "draw" && this.current) {
				const last = this.current.points[this.current.points.length - 1];
				if (Math.hypot(last[0] - x, last[1] - y) * this.k < 0.5) continue;
				this.current.points.push([x, y, p]);
			} else if (this.mode === "erase") {
				this.eraseAt(x, y);
			} else if (this.mode === "lasso") {
				this.lasso.push([x, y]);
			} else if (this.mode === "move") {
				this.moveDelta = [x - this.moveStart[0], y - this.moveStart[1]];
			}
		}
		this.predicted = [];
		if (this.opts.eInk && this.mode === "draw" && typeof e.getPredictedEvents === "function") {
			for (const ev of e.getPredictedEvents()) this.predicted.push(this.toLogical(ev, r));
		}
		this.redrawWet();
	};

	private onUp = (e: PointerEvent) => {
		if (this.scroll.end(e)) return;
		if (this.touches.has(e.pointerId)) {
			this.touches.delete(e.pointerId);
			this.panPrev = null;
			if (!this.touches.size) this.opts.onViewChange();
			return;
		}
		if (e.pointerId !== this.activeId) return;
		this.activeId = null;
		this.predicted = [];
		const mode = this.mode;
		this.mode = null;

		if (mode === "draw" && this.current) {
			const s = this.current;
			this.current = null;
			this.pushUndo();
			this.doc.strokes = [...this.doc.strokes, s];
			this.afterChange();
		} else if (mode === "erase") {
			if (this.erasedAny) this.afterChange();
			else this.undoStack.pop();
		} else if (mode === "lasso") {
			this.selectLasso();
			this.lasso = [];
		} else if (mode === "move") {
			const [dx, dy] = this.moveDelta;
			if (dx || dy) {
				this.pushUndo();
				const moved = new Set<Stroke>();
				this.doc.strokes = this.doc.strokes.map((s) => {
					if (!this.selection.has(s)) return s;
					const t = translateStroke(s, dx, dy);
					moved.add(t);
					return t;
				});
				this.selection = moved;
				this.moveDelta = [0, 0];
				this.afterChange();
			} else {
				this.redrawBase();
			}
		}
		this.redrawWet();
	};

	private onWheel = (e: WheelEvent) => {
		if (this.locked || this.doc.type !== "drawing") return;
		e.preventDefault();
		e.stopPropagation();
		const v = this.view;
		const r = this.wet.getBoundingClientRect();
		if (e.ctrlKey || e.metaKey) {
			const sx = e.clientX - r.left, sy = e.clientY - r.top;
			const lx = sx / v.zoom + v.x, ly = sy / v.zoom + v.y;
			v.zoom = clamp(v.zoom * Math.exp(-e.deltaY * 0.01), 0.1, 8);
			v.x = lx - sx / v.zoom;
			v.y = ly - sy / v.zoom;
		} else {
			v.x += e.deltaX / v.zoom;
			v.y += e.deltaY / v.zoom;
		}
		this.redrawBase();
		this.redrawWet();
		this.opts.onViewChange();
	};

	private handlePan() {
		const pts = [...this.touches.values()];
		const r = this.wet.getBoundingClientRect();
		const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length - r.left;
		const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length - r.top;
		const dist = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
		const prev = this.panPrev;
		if (prev && prev.n === pts.length) {
			const v = this.view;
			const lx = prev.cx / v.zoom + v.x;
			const ly = prev.cy / v.zoom + v.y;
			if (pts.length > 1 && prev.dist > 0 && dist > 0) v.zoom = clamp((v.zoom * dist) / prev.dist, 0.1, 8);
			v.x = lx - cx / v.zoom;
			v.y = ly - cy / v.zoom;
			this.redrawBase();
			this.redrawWet();
		}
		this.panPrev = { cx, cy, dist, n: pts.length };
	}

	// ---------- edits ----------

	private eraseAt(x: number, y: number) {
		const r = 6 / this.k;
		const before = this.doc.strokes.length;
		this.doc.strokes = this.doc.strokes.filter((s) => {
			const reach = r + s.size / 2;
			const pts = s.points;
			if (pts.length === 1) return Math.hypot(pts[0][0] - x, pts[0][1] - y) > reach;
			for (let i = 1; i < pts.length; i++) {
				if (distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) <= reach) return false;
			}
			return true;
		});
		if (this.doc.strokes.length !== before) {
			this.erasedAny = true;
			this.redrawBase();
		}
	}

	private selectLasso() {
		this.selection.clear();
		if (this.lasso.length < 3) return;
		for (const s of this.doc.strokes) {
			let inside = 0;
			for (const [x, y] of s.points) if (pointInPolygon(x, y, this.lasso)) inside++;
			if (inside / s.points.length >= 0.5) this.selection.add(s);
		}
	}

	private pushUndo() {
		this.undoStack.push(this.doc.strokes);
		if (this.undoStack.length > 200) this.undoStack.shift();
		this.redoStack = [];
	}

	undo() {
		const prev = this.undoStack.pop();
		if (!prev) return;
		this.redoStack.push(this.doc.strokes);
		this.doc.strokes = prev;
		this.selection.clear();
		this.afterChange();
	}

	redo() {
		const next = this.redoStack.pop();
		if (!next) return;
		this.undoStack.push(this.doc.strokes);
		this.doc.strokes = next;
		this.selection.clear();
		this.afterChange();
	}

	deleteSelection() {
		if (!this.selection.size) return;
		this.pushUndo();
		this.doc.strokes = this.doc.strokes.filter((s) => !this.selection.has(s));
		this.selection.clear();
		this.afterChange();
	}

	clearAll() {
		if (!this.doc.strokes.length) return;
		this.pushUndo();
		this.doc.strokes = [];
		this.selection.clear();
		this.afterChange();
	}

	/** Swap in a document that changed on disk (e.g. synced from another device). */
	replaceDoc(doc: InkDoc) {
		this.doc = doc;
		this.undoStack = [];
		this.redoStack = [];
		this.selection.clear();
		this.current = null;
		this.mode = null;
		this.updateTouchAction();
		if (!this.autoGrow()) {
			this.cssW = 0;
			this.layout();
		}
	}

	/** Drawing: change embed height (CSS px). */
	setEmbedHeight(h: number) {
		this.doc.embedHeight = clamp(Math.round(h), 150, 3000);
		this.cssW = 0;
		this.layout();
	}

	/** Writing: grow/shrink the page to fit the ink plus buffer lines. Returns true if relaid out. */
	autoGrow(): boolean {
		if (this.doc.type !== "writing") return false;
		let maxY = 0;
		for (const s of this.doc.strokes) for (const p of s.points) maxY = Math.max(maxY, p[1]);
		const lines = Math.max(MIN_LINES, Math.ceil(maxY / LINE_H)) + this.opts.bufferLines;
		const h = lines * LINE_H;
		if (h === this.doc.height) return false;
		this.doc.height = h;
		this.cssW = 0;
		this.layout();
		return true;
	}

	private afterChange() {
		if (!this.autoGrow()) this.redrawBase();
		this.redrawWet();
		this.opts.onChange();
	}
}

function clamp(n: number, lo: number, hi: number) {
	return Math.max(lo, Math.min(hi, n));
}
