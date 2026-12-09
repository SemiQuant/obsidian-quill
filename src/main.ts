import { Editor, MarkdownView, Menu, Notice, Platform, Plugin, TFile, moment, normalizePath } from "obsidian";
import { findBlocks } from "./blocks";
import { convertInk } from "./convert";
import { InkEmbed } from "./embed";
import { emptyDoc, serialize } from "./format";
import { DEFAULT_SETTINGS, ProviderConfig, QuillSettings, QuillSettingTab } from "./settings";
import { BLOCK, InkType, LEGACY_BLOCK } from "./types";
import { disposeOcr } from "./ocr/engine";
import { ICON, registerIcons } from "./icons";
import { editLockExtension } from "./editLock";
import { CliId, CLIS } from "./cli";
import { PROVIDERS } from "./ai";

const LOCAL_PATHS = "quill-cli-paths";

/** data.json as saved: any field may be missing or come from an older version. */
type StoredSettings = Partial<Omit<QuillSettings, "providers" | "cli">> & {
	providers?: Partial<Record<string, Partial<ProviderConfig>>>;
	cli?: { tool?: string; models?: Partial<Record<CliId, string>> };
};

export default class QuillPlugin extends Plugin {
	settings!: QuillSettings;
	private embeds = new Set<InkEmbed>();
	private pendingUnlock: string | null = null;

	async onload() {
		registerIcons();
		this.registerEditorExtension(editLockExtension);
		await this.loadSettings();
		this.addSettingTab(new QuillSettingTab(this.app, this));

		for (const type of ["writing", "drawing"] as InkType[]) for (const lang of [BLOCK[type], LEGACY_BLOCK[type]]) {
			this.registerMarkdownCodeBlockProcessor(lang, (source, el, ctx) => {
				const m = source.match(/^\s*file:\s*(.+?)\s*$/m);
				if (!m) {
					el.createDiv({ cls: "quill-error", text: 'Quill: block needs a "file: path/to.svg" line' });
					return;
				}
				ctx.addChild(new InkEmbed(this, el, normalizePath(m[1]), type, ctx));
			});
		}

		this.addCommand({
			id: "insert-writing",
			name: "Insert handwriting",
			icon: ICON.pen,
			editorCallback: (editor) => this.insertBlock(editor, "writing"),
		});
		this.addCommand({
			id: "insert-drawing",
			name: "Insert drawing",
			icon: "brush",
			editorCallback: (editor) => this.insertBlock(editor, "drawing"),
		});
		this.addCommand({
			id: "convert-at-cursor",
			name: "Convert handwriting at cursor to Markdown",
			icon: "sparkles",
			editorCallback: (editor, view) => this.convertAtCursor(editor, view as MarkdownView, false),
		});
		this.addCommand({
			id: "convert-at-cursor-force",
			name: "Re-convert handwriting at cursor (ignore saved transcript)",
			icon: "refresh-cw",
			editorCallback: (editor, view) => this.convertAtCursor(editor, view as MarkdownView, true),
		});
		this.addCommand({
			id: "convert-all",
			name: "Convert all handwriting in this note",
			icon: "wand-sparkles",
			editorCallback: async (editor, view) => {
				const path = (view as MarkdownView).file?.path;
				if (!path) return;
				const files = findBlocks(editor.getValue()).map((b) => normalizePath(b.file)).filter(Boolean);
				if (!files.length) return new Notice("Quill: no handwriting in this note.");
				let ok = 0;
				for (const f of files) if (await convertInk(this, f, path)) ok++;
				new Notice(`Quill: converted ${ok} of ${files.length}.`);
			},
		});

		// Left ribbon button with Quill's own icon (Obsidian hides plugin icons in
		// the settings sidebar, so this is where the icon shows on desktop).
		this.addRibbonIcon(ICON.logo, "Quill", (evt) => {
			const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
			if (!editor) return new Notice("Quill: open a note to insert handwriting.");
			const menu = new Menu();
			menu.addItem((i) => i.setTitle("Insert handwriting").setIcon(ICON.pen).onClick(() => this.insertBlock(editor, "writing")));
			menu.addItem((i) => i.setTitle("Insert drawing").setIcon("brush").onClick(() => this.insertBlock(editor, "drawing")));
			menu.showAtMouseEvent(evt);
		});

		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor) => {
				menu.addItem((i) => i.setTitle("Insert handwriting").setIcon(ICON.pen).onClick(() => this.insertBlock(editor, "writing")));
				menu.addItem((i) => i.setTitle("Insert drawing").setIcon("brush").onClick(() => this.insertBlock(editor, "drawing")));
			})
		);

		// Keep block references valid when an ink file is renamed or moved.
		this.registerEvent(
			this.app.vault.on("rename", async (file, oldPath) => {
				if (!(file instanceof TFile) || file.extension !== "svg") return;
				for (const md of this.app.vault.getMarkdownFiles()) {
					const text = await this.app.vault.cachedRead(md);
					if (!text.includes(oldPath)) continue;
					await this.app.vault.process(md, (t) =>
						t
							.split(`file: ${oldPath}\n`).join(`file: ${file.path}\n`)
							.split(`quill-output: ${oldPath} %%`).join(`quill-output: ${file.path} %%`)
							.split(`quillmark-output: ${oldPath} %%`).join(`quill-output: ${file.path} %%`)
					);
				}
			})
		);

		this.registerEvent(this.app.workspace.on("css-change", () => this.embeds.forEach((e) => e.canvas?.refreshTheme())));
	}

	onunload() {
		// Obsidian doesn't wait for unload: save open blocks, then free the reader.
		void Promise.all([...this.embeds].map((e) => e.flush())).then(() => disposeOcr());
	}

	async loadSettings() {
		const data = ((await this.loadData()) ?? {}) as StoredSettings;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		// Merge per-provider configs so new providers get defaults.
		this.settings.providers = Object.fromEntries(
			Object.entries(DEFAULT_SETTINGS.providers).map(([id, def]) => [id, { ...def, ...(data.providers?.[id] ?? {}) }])
		) as QuillSettings["providers"];
		const cli = DEFAULT_SETTINGS.cli;
		this.settings.cli = {
			tool: data.cli?.tool && data.cli.tool in CLIS ? (data.cli.tool as CliId) : cli.tool,
			// Program paths differ per computer, so they live in this device's storage, not the synced data.json.
			paths: { ...cli.paths, ...((this.app.loadLocalStorage(LOCAL_PATHS) as Partial<Record<CliId, string>> | null) ?? {}) },
			models: { ...cli.models, ...(data.cli?.models ?? {}) },
		};
		if (!(this.settings.mobileProvider in PROVIDERS) || this.settings.mobileProvider === "cli") this.settings.mobileProvider = "builtin";
		// The pen used to start at size 4, never chosen by the user (there is no setting for it): now the thinnest.
		if (data.penSize === 4) this.settings.penSize = DEFAULT_SETTINGS.penSize;
	}

	async saveSettings() {
		this.app.saveLocalStorage(LOCAL_PATHS, this.settings.cli.paths);
		const { paths: _local, ...cli } = this.settings.cli;
		await this.saveData({ ...this.settings, cli });
	}

	registerEmbed(e: InkEmbed) {
		this.embeds.add(e);
	}
	unregisterEmbed(e: InkEmbed) {
		this.embeds.delete(e);
	}
	liveEmbed(path: string): InkEmbed | undefined {
		// Live Preview can leave detached copies around; only trust the one on screen.
		for (const e of this.embeds) if (e.path === path && e.canvas && e.containerEl.isConnected) return e;
	}
	refreshEmbeds() {
		this.embeds.forEach((e) => e.applySettings());
	}
	takePendingUnlock(path: string): boolean {
		if (this.pendingUnlock !== path) return false;
		this.pendingUnlock = null;
		return true;
	}

	private async insertBlock(editor: Editor, type: InkType) {
		const folder = normalizePath(type === "writing" ? this.settings.writingFolder : this.settings.drawingFolder);
		if (!this.app.vault.getAbstractFileByPath(folder)) await this.app.vault.createFolder(folder);
		const stamp = moment().format("YYYY-MM-DD HHmmss");
		let path = normalizePath(`${folder}/${stamp}.svg`);
		for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) path = normalizePath(`${folder}/${stamp} ${n}.svg`);
		await this.app.vault.create(path, serialize(emptyDoc(type)));

		const cur = editor.getCursor();
		const line = editor.getLine(cur.line);
		const before = line.trim().length ? "\n\n" : "";
		const block = `${before}\`\`\`${BLOCK[type]}\nfile: ${path}\n\`\`\`\n`;
		this.pendingUnlock = path;
		const at = { line: cur.line, ch: line.length };
		editor.replaceRange(block, at);
		const lines = block.split("\n").length - 1;
		editor.setCursor({ line: cur.line + lines, ch: 0 });
		// Phones and tablets: the new block opens for the pen, so put the keyboard and caret away.
		if (Platform.isMobile) editor.blur();
	}

	private async convertAtCursor(editor: Editor, view: MarkdownView, force: boolean) {
		const path = view.file?.path;
		if (!path) return;
		const line = editor.getCursor().line;
		const blocks = findBlocks(editor.getValue());
		// The block under the cursor, else the nearest one above it.
		const block =
			blocks.find((b) => line >= b.start && line <= b.end) ?? [...blocks].reverse().find((b) => b.end < line);
		if (!block?.file) return new Notice("Quill: no handwriting block at or above the cursor.");
		await convertInk(this, normalizePath(block.file), path, force);
	}
}
