import { MarkdownPostProcessorContext, MarkdownRenderChild, Platform, TFile, debounce, setIcon } from "obsidian";
import { onTap } from "./tap";
import { holdEditor } from "./editLock";
import type QuillPlugin from "./main";
import { InkCanvas } from "./canvas";
import { convertInk } from "./convert";
import { parse, serialize } from "./format";
import { InkDoc, InkType, Tool } from "./types";

const PEN_COLORS = ["auto", "#e03131", "#1971c2", "#2f9e44", "#f08c00", "#9c36b5"];
const HL_COLORS = ["#ffd43b", "#8ce99a", "#74c0fc", "#ffa8a8"];
const PEN_SIZES = [2, 4, 8];
const HL_SIZES = [12, 22, 34];

export class InkEmbed extends MarkdownRenderChild {
	canvas: InkCanvas | null = null;
	private file: TFile | null = null;
	private root!: HTMLElement;
	private toolbar!: HTMLElement;
	private dirty = false;
	private lastText = "";
	private requestSave = debounce(() => void this.flush(), 800, true);
	/** Gives the note back its editing when the block locks (see editLock.ts). */
	private releaseEditor: (() => void) | null = null;

	constructor(
		private plugin: QuillPlugin,
		containerEl: HTMLElement,
		readonly path: string,
		private type: InkType,
		private ctx: MarkdownPostProcessorContext
	) {
		super(containerEl);
	}

	get doc(): InkDoc {
		return this.canvas!.doc;
	}

	onload() {
		void this.setup();
	}

	private async setup() {
		const root = (this.root = this.containerEl.createDiv({ cls: ["quill-embed", `quill-${this.type}`, "is-locked"] }));
		// Keep clicks inside the embed away from the Live Preview editor.
		for (const ev of ["mousedown", "pointerdown", "click"]) root.addEventListener(ev, (e) => e.stopPropagation());

		const f = this.plugin.app.vault.getAbstractFileByPath(this.path);
		if (!(f instanceof TFile)) {
			root.createDiv({ cls: "quill-error", text: `Quill: file not found: ${this.path}` });
			return;
		}
		this.file = f;
		let doc: InkDoc;
		try {
			this.lastText = await this.plugin.app.vault.read(f);
			doc = parse(this.lastText);
		} catch (e) {
			root.createDiv({ cls: "quill-error", text: `Quill: ${(e as Error).message}` });
			return;
		}

		this.toolbar = root.createDiv({ cls: "quill-toolbar" });
		// iPad: a Pencil or finger tap here must not reach the note's text editing (caret, Paste / Select
		// menu, Scribble). The buttons react to the pointer instead (onTap).
		this.toolbar.addEventListener(
			"touchstart",
			(e) => {
				if (e.cancelable) e.preventDefault();
			},
			{ passive: false }
		);
		const stage = root.createDiv({ cls: "quill-stage" });
		const s = this.plugin.settings;
		this.canvas = new InkCanvas(
			stage,
			doc,
			{
				penOnly: s.penOnly,
				bufferLines: s.bufferLines,
				eInk: s.eInk,
				onChange: () => this.markDirty(),
				onViewChange: () => this.markDirty(),
			},
			{
				pen: { color: s.penColor, size: s.penSize },
				highlighter: { color: s.highlighterColor, size: s.highlighterSize },
			}
		);
		this.canvas.autoGrow();

		const hint = stage.createDiv({ cls: "quill-hint", text: this.type === "writing" ? "Tap to write" : "Tap to draw" });
		hint.toggleClass("is-empty", !doc.strokes.length);
		// A tap opens the block: pen and finger on lifting (a Pencil touch is cancelled, so no click follows), mouse on click.
		onTap(stage, () => {
			if (this.canvas?.locked) this.unlock();
		});

		if (this.type === "drawing") this.addResizeHandle(root);

		// Pick up edits made elsewhere (another pane, or another device via sync).
		this.registerEvent(
			this.plugin.app.vault.on("modify", async (file) => {
				if (file !== this.file || this.dirty || !this.canvas) return;
				const text = await this.plugin.app.vault.read(this.file);
				if (text === this.lastText) return;
				try {
					const next = parse(text);
					this.lastText = text;
					this.canvas.replaceDoc(next);
					this.root.querySelector(".quill-hint")?.toggleClass("is-empty", !next.strokes.length);
				} catch {
					/* half-synced file; wait for the next change */
				}
			})
		);

		this.plugin.registerEmbed(this);
		this.buildToolbar();
		if (this.plugin.takePendingUnlock(this.path)) this.unlock();
	}

	onunload() {
		this.releaseEditor?.();
		this.releaseEditor = null;
		if (this.dirty) void this.flush();
		this.canvas?.destroy();
		this.plugin.unregisterEmbed(this);
	}

	applySettings() {
		const s = this.plugin.settings;
		this.canvas?.setOptions({ penOnly: s.penOnly, bufferLines: s.bufferLines, eInk: s.eInk });
		if (this.canvas?.autoGrow()) this.markDirty();
	}

	private markDirty() {
		this.dirty = true;
		this.root.querySelector(".quill-hint")?.toggleClass("is-empty", !this.doc.strokes.length);
		this.requestSave();
	}

	/** Write the ink file now. force=true writes even if nothing changed (e.g. new transcript). */
	async flush(force = false) {
		if (!this.file || !this.canvas || (!this.dirty && !force)) return;
		this.dirty = false;
		this.lastText = serialize(this.canvas.doc);
		await this.plugin.app.vault.modify(this.file, this.lastText);
	}

	unlock() {
		if (!this.canvas) return;
		this.canvas.setLocked(false);
		this.root.removeClass("is-locked");
		this.buildToolbar();
		// Phones and tablets: no editable text around an open block, so Scribble can't type the writing into the note.
		this.holdEditorWhenShown();
	}

	/** A block opened as it is inserted may not be in the page yet: wait until it is, then hold the editor. */
	private holdEditorWhenShown(tries = 0) {
		if (!Platform.isMobile || this.releaseEditor || !this.canvas || this.canvas.locked) return;
		if (!this.containerEl.isConnected) {
			if (tries < 300) window.requestAnimationFrame(() => this.holdEditorWhenShown(tries + 1));
			return;
		}
		this.releaseEditor = holdEditor(this.containerEl, this);
	}

	async lock() {
		if (!this.canvas) return;
		this.canvas.setLocked(true);
		this.root.addClass("is-locked");
		this.releaseEditor?.();
		this.releaseEditor = null;
		await this.flush();
		if (this.plugin.settings.autoConvertOnLock && this.doc.strokes.length) {
			await convertInk(this.plugin, this.path, this.ctx.sourcePath);
		}
	}

	private addResizeHandle(root: HTMLElement) {
		const handle = root.createDiv({ cls: "quill-resize", attr: { "aria-label": "Drag to resize" } });
		let startY = 0, startH = 0;
		const move = (e: PointerEvent) => this.canvas?.setEmbedHeight(startH + e.clientY - startY);
		const up = (e: PointerEvent) => {
			handle.releasePointerCapture(e.pointerId);
			handle.removeEventListener("pointermove", move);
			handle.removeEventListener("pointerup", up);
			this.markDirty();
		};
		handle.addEventListener("pointerdown", (e) => {
			e.preventDefault();
			e.stopPropagation();
			startY = e.clientY;
			startH = this.doc.embedHeight ?? 400;
			handle.setPointerCapture(e.pointerId);
			handle.addEventListener("pointermove", move);
			handle.addEventListener("pointerup", up);
		});
	}

	private buildToolbar() {
		const c = this.canvas;
		if (!c) return;
		const tb = this.toolbar;
		tb.empty();
		const btn = (icon: string, label: string, onClick: () => void, active = false) => {
			const b = tb.createEl("button", { cls: "quill-btn clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.toggleClass("is-active", active);
			onTap(b, () => onClick());
			return b;
		};
		const sep = () => tb.createDiv({ cls: "quill-sep" });

		const tools: [Tool, string, string][] = [
			["pen", "pen", "Pen"],
			["highlighter", "highlighter", "Highlighter"],
			["eraser", "eraser", "Eraser"],
			["lasso", "lasso", "Select"],
		];
		for (const [tool, icon, label] of tools) {
			btn(icon, label, () => {
				c.tool = tool;
				c.selection.clear();
				this.buildToolbar();
			}, c.tool === tool);
		}
		sep();

		const inkTool = c.tool === "highlighter" ? "highlighter" : "pen";
		const style = c.style[inkTool];
		for (const color of inkTool === "pen" ? PEN_COLORS : HL_COLORS) {
			const b = tb.createEl("button", { cls: "quill-swatch", attr: { "aria-label": color === "auto" ? "Theme color" : color } });
			b.createSpan({ cls: "quill-dot" }).style.background = color === "auto" ? "var(--text-normal)" : color;
			b.toggleClass("is-active", style.color === color);
			onTap(b, () => {
				style.color = color;
				if (c.tool !== "highlighter") c.tool = "pen";
				this.buildToolbar();
			});
		}
		sep();
		const sizes = inkTool === "pen" ? PEN_SIZES : HL_SIZES;
		sizes.forEach((size, i) => {
			const b = tb.createEl("button", { cls: "quill-size", attr: { "aria-label": `Size ${size}` } });
			const dot = b.createDiv();
			dot.style.width = dot.style.height = `${4 + i * 4}px`;
			b.toggleClass("is-active", style.size === size);
			onTap(b, () => {
				style.size = size;
				this.buildToolbar();
			});
		});
		sep();
		btn("undo-2", "Undo", () => c.undo());
		btn("redo-2", "Redo", () => c.redo());
		btn("trash-2", "Delete selection (or clear all when nothing is selected)", () => {
			if (c.selection.size) c.deleteSelection();
			else c.clearAll(); // undoable
		});

		tb.createDiv({ cls: "quill-spacer" });
		const conv = tb.createEl("button", { cls: "quill-convert mod-cta", text: "Convert" });
		setIcon(conv.createSpan({ cls: "quill-convert-icon" }), "sparkles");
		onTap(conv, async (e) => {
			if (conv.disabled) return;
			conv.disabled = true;
			conv.addClass("is-busy");
			try {
				await convertInk(this.plugin, this.path, this.ctx.sourcePath, e.shiftKey);
			} finally {
				conv.disabled = false;
				conv.removeClass("is-busy");
			}
		});
		btn("lock", "Done (lock)", () => void this.lock());
	}
}

