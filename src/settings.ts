import { App, ButtonComponent, Notice, Platform, PluginSettingTab, Setting, requireApiVersion } from "obsidian";
import { ICON } from "./icons";
import type QuillPlugin from "./main";
import { PROVIDERS, ProviderId, activeProvider, makeTestCanvas, providerName, testProvider } from "./ai";
import { CLIS, CliId, describeCli, forgetShellEnv } from "./cli";
import { OCR_DOWNLOAD_MB, loadOcr, ocrCanvas, ocrDelete, ocrIsDownloaded } from "./ocr/engine";

export type OutputMode = "below" | "replace" | "newNote" | "transcript";

export interface ProviderConfig {
	apiKey: string;
	model: string;
	baseUrl: string;
}

export interface CliSettings {
	tool: CliId;
	/** Optional full path per tool; empty means find it automatically. */
	paths: Record<CliId, string>;
	/** Model per tool; empty means the tool's own default. */
	models: Record<CliId, string>;
}

export interface QuillSettings {
	provider: ProviderId;
	providers: Record<ProviderId, ProviderConfig>;
	cli: CliSettings;
	/** What phones and tablets use when the provider is a command-line app. */
	mobileProvider: ProviderId;
	systemPrompt: string;
	maxTokens: number;
	outputMode: OutputMode;
	autoConvertOnLock: boolean;
	writingFolder: string;
	drawingFolder: string;
	penOnly: boolean;
	eInk: boolean;
	bufferLines: number;
	penColor: string;
	penSize: number;
	highlighterColor: string;
	highlighterSize: number;
}

export const DEFAULT_PROMPT = `You convert a photo of handwritten notes into clean Markdown for Obsidian.

Rules:
- Output only the Markdown. No preamble, no explanation, no code fence around the whole answer.
- Keep the structure you see: headings, paragraphs, bullet and numbered lists, checkboxes (- [ ] / - [x]) and indentation.
- Underlined, boxed or large titles become headings.
- Write any grid or ruled table as a GitHub-flavored Markdown table.
- Write math as LaTeX: inline $...$ and display $$...$$.
- Keep the writer's own words, abbreviations and technical terms (gene names, reagents, units). Do not correct or rephrase them.
- Arrows become →, ←, ↑, ↓ where used as symbols.
- If a word is illegible, write [?]. Describe a sketch or diagram in one short italic line, like *[sketch: plate layout]*.`;

export const DEFAULT_SETTINGS: QuillSettings = {
	provider: "builtin",
	providers: Object.fromEntries(
		Object.entries(PROVIDERS).map(([id, p]) => [id, { apiKey: "", model: p.defaultModel, baseUrl: p.defaultBaseUrl }])
	) as Record<ProviderId, ProviderConfig>,
	cli: {
		tool: "claude",
		paths: { claude: "", codex: "" },
		models: { claude: CLIS.claude.defaultModel, codex: CLIS.codex.defaultModel },
	},
	mobileProvider: "builtin",
	systemPrompt: DEFAULT_PROMPT,
	maxTokens: 4096,
	outputMode: "below",
	autoConvertOnLock: false,
	writingFolder: "Ink/Writing",
	drawingFolder: "Ink/Drawing",
	penOnly: true,
	eInk: false,
	bufferLines: 3,
	penColor: "auto",
	penSize: 2,
	highlighterColor: "#ffd43b",
	highlighterSize: 22,
};

const activeMobile = (id: ProviderId): ProviderId => (id === "cli" ? "builtin" : id);

export class QuillSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: QuillPlugin) {
		super(app, plugin);
		// For Obsidian versions that show plugin icons in the settings sidebar (1.15 hides them; the ribbon button shows it).
		if (requireApiVersion("1.11.0")) this.icon = ICON.logo;
	}

	display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		containerEl.empty();

		const support = containerEl.createDiv({ cls: "quill-support" });
		support.createSpan({ text: "Quill is free for personal use (commercial use needs a license). If it saves you time, you can support it here: " });
		const bmc = support.createEl("a", {
			cls: "quill-bmc",
			text: "☕ Buy me a coffee",
			href: "https://buymeacoffee.com/semiquant",
		});
		bmc.setAttr("target", "_blank");
		bmc.setAttr("rel", "noopener");

		new Setting(containerEl).setName("Handwriting conversion").setHeading();

		new Setting(containerEl)
			.setName("Provider")
			.setDesc("Which AI service reads your handwriting.")
			.addDropdown((d) => {
				for (const [id, p] of Object.entries(PROVIDERS)) if (id !== "cli" || Platform.isDesktopApp || s.provider === "cli") d.addOption(id, p.label);
				d.setValue(s.provider).onChange(async (v) => {
					s.provider = v as ProviderId;
					await save();
					this.display();
				});
			});

		const info = PROVIDERS[s.provider];

		if (info.kind === "builtin") this.builtinSettings(containerEl);
		else if (info.kind === "cli") this.cliSettings(containerEl);
		else this.providerFields(containerEl, s.provider);

		new Setting(containerEl)
			.setName("Test connection")
			.setDesc("Reads a small generated image of the text \"Hello 42\" and shows what comes back.")
			.addButton((b) =>
				b.setButtonText("Test").onClick(async () => {
					b.setDisabled(true).setButtonText("Testing…");
					try {
						const out =
							PROVIDERS[activeProvider(s)].kind === "builtin"
								? await ocrCanvas(this.app, this.plugin.manifest.dir!, makeTestCanvas(), (m) => {
										b.setButtonText(m.slice(0, 30));
									})
								: await testProvider(s);
						new Notice(`Quill: ${providerName(s)} replied: ${out.slice(0, 200)}`, 8000);
					} catch (e) {
						new Notice(`Quill: ${(e as Error).message}`, 10000);
					} finally {
						b.setDisabled(false).setButtonText("Test");
					}
				})
			);

		new Setting(containerEl)
			.setName("Where converted text goes")
			.addDropdown((d) =>
				d
					.addOptions({
						below: "Below the handwriting (re-convert replaces it)",
						replace: "Replace the handwriting block",
						newNote: "New note",
						transcript: "Only store in the ink file",
					})
					.setValue(s.outputMode)
					.onChange(async (v) => {
						s.outputMode = v as OutputMode;
						await save();
					})
			);

		new Setting(containerEl)
			.setName("Convert when locking")
			.setDesc("Convert automatically when you lock a handwriting block (skipped if the ink has not changed).")
			.addToggle((t) =>
				t.setValue(s.autoConvertOnLock).onChange(async (v) => {
					s.autoConvertOnLock = v;
					await save();
				})
			);

		if (info.kind !== "builtin") this.promptSettings(containerEl);

		new Setting(containerEl).setName("Pen and canvas").setHeading();

		new Setting(containerEl)
			.setName("Pen only")
			.setDesc("Only a stylus draws. Fingers scroll the note (writing) or pan and zoom (drawing). Turn off to draw with a finger or mouse on touch devices; mouse always draws.")
			.addToggle((t) =>
				t.setValue(s.penOnly).onChange(async (v) => {
					s.penOnly = v;
					await save();
					this.plugin.refreshEmbeds();
				})
			);

		new Setting(containerEl)
			.setName("E-ink mode")
			.setDesc("For e-ink tablets such as Boox. Ink being written follows the pen tip with no smoothing lag and draws slightly ahead of it. Strokes are smoothed as usual when the pen lifts. On Boox, also set Obsidian's refresh mode to Fast or Ultrafast.")
			.addToggle((t) =>
				t.setValue(s.eInk).onChange(async (v) => {
					s.eInk = v;
					await save();
					this.plugin.refreshEmbeds();
				})
			);

		new Setting(containerEl)
			.setName("Buffer lines")
			.setDesc("Empty lines kept below your writing so the block grows as you write.")
			.addSlider((sl) =>
				sl
					.setLimits(1, 8, 1)
					.setDynamicTooltip()
					.setValue(s.bufferLines)
					.onChange(async (v) => {
						s.bufferLines = v;
						await save();
						this.plugin.refreshEmbeds();
					})
			);

		new Setting(containerEl)
			.setName("Writing folder")
			.setDesc("Where new handwriting files are created.")
			.addText((t) =>
				t.setValue(s.writingFolder).onChange(async (v) => {
					s.writingFolder = v.trim() || DEFAULT_SETTINGS.writingFolder;
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Drawing folder")
			.addText((t) =>
				t.setValue(s.drawingFolder).onChange(async (v) => {
					s.drawingFolder = v.trim() || DEFAULT_SETTINGS.drawingFolder;
					await save();
				})
			);
	}

	private promptSettings(containerEl: HTMLElement) {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		new Setting(containerEl)
			.setName("Instructions to the model")
			.setDesc("System prompt sent with every conversion.")
			.addTextArea((t) => {
				t.inputEl.rows = 12;
				t.inputEl.addClass("quill-prompt");
				t.setValue(s.systemPrompt).onChange(async (v) => {
					s.systemPrompt = v;
					await save();
				});
			})
			.addExtraButton((b) =>
				b
					.setIcon("rotate-ccw")
					.setTooltip("Reset to default")
					.onClick(async () => {
						s.systemPrompt = DEFAULT_PROMPT;
						await save();
						this.display();
					})
			);

		new Setting(containerEl)
			.setName("Max output tokens")
			.addText((t) =>
				t.setValue(String(s.maxTokens)).onChange(async (v) => {
					const n = parseInt(v, 10);
					if (n > 0) {
						s.maxTokens = n;
						await save();
					}
				})
			);
	}

	private cliSettings(containerEl: HTMLElement) {
		const s = this.plugin.settings;
		const save = () => this.plugin.saveSettings();
		const tool = s.cli.tool;
		const info = CLIS[tool];

		if (!Platform.isDesktopApp) {
			// This device can't run the app: set up what it uses instead (the same choice as "On phones and tablets" on a computer).
			this.mobileChoice(containerEl, "Command-line apps run only on a computer. On this device Quill uses:");
			return;
		}

		new Setting(containerEl)
			.setName("App")
			.setDesc("Quill runs this app with your own sign-in and plan. It never sees your account or password.")
			.addDropdown((d) => {
				for (const [id, c] of Object.entries(CLIS)) d.addOption(id, c.label);
				d.setValue(tool).onChange(async (v) => {
					s.cli.tool = v as CliId;
					await save();
					this.display();
				});
			});

		const status = new Setting(containerEl).setName("Status").setDesc("Looking for it…");
		const check = async () => {
			status.setDesc("Looking for it…");
			const r = await describeCli(tool, s.cli.paths[tool]);
			status.descEl.empty();
			status.descEl.appendText(r.text);
			if (!r.ok && !r.found) {
				status.descEl.createEl("br");
				status.descEl.appendText(`Install it (`);
				status.descEl.createEl("a", { text: info.install, href: info.install });
				status.descEl.appendText(`), then: ${info.signIn}`);
			}
		};
		status.addExtraButton((b) =>
			b
				.setIcon("refresh-cw")
				.setTooltip("Check again")
				.onClick(() => {
					forgetShellEnv();
					void check();
				})
		);
		void check();

		new Setting(containerEl)
			.setName("Program path")
			.setDesc("Leave empty to find it automatically. Set the full path if Quill can't find it. Kept on this computer only.")
			.addText((t) =>
				t.setPlaceholder("found automatically").setValue(s.cli.paths[tool]).onChange(async (v) => {
					s.cli.paths[tool] = v.trim();
					await save();
				})
			);

		new Setting(containerEl)
			.setName("Model")
			.setDesc(info.modelHint)
			.addText((t) =>
				t.setPlaceholder(info.defaultModel || "app default").setValue(s.cli.models[tool]).onChange(async (v) => {
					s.cli.models[tool] = v.trim();
					await save();
				})
			);

		this.mobileChoice(containerEl, "On phones and tablets");
	}

	/** Which provider phones and tablets use instead of a command-line app, with that provider's own fields. */
	private mobileChoice(containerEl: HTMLElement, name: string) {
		const s = this.plugin.settings;
		new Setting(containerEl)
			.setName(name)
			.setDesc(Platform.isDesktopApp ? "They can't run command-line apps, so they use this instead." : "")
			.addDropdown((d) => {
				for (const [id, p] of Object.entries(PROVIDERS)) if (id !== "cli") d.addOption(id, p.label);
				d.setValue(s.mobileProvider === "cli" ? "builtin" : s.mobileProvider).onChange(async (v) => {
					s.mobileProvider = v as ProviderId;
					await this.plugin.saveSettings();
					this.display();
				});
			});
		const id = activeMobile(s.mobileProvider);
		if (PROVIDERS[id].kind === "builtin") {
			if (!Platform.isDesktopApp) this.builtinSettings(containerEl);
		} else this.providerFields(containerEl, id);
	}

	/** API key, model and base URL of one cloud or server provider. */
	private providerFields(containerEl: HTMLElement, id: ProviderId) {
		const save = () => this.plugin.saveSettings();
		const info = PROVIDERS[id];
		const cfg = this.plugin.settings.providers[id];
		const who = id === this.plugin.settings.provider ? "" : ` (${info.label})`;

		if (info.needsKey !== "no") {
			new Setting(containerEl)
				.setName(`API key${who}`)
				.setDesc(
					`Stored in this vault's ${this.app.vault.configDir}/plugins/quill/data.json, which syncs with the vault (iCloud included). ${info.keyHint}`
				)
				.addText((t) => {
					t.inputEl.type = "password";
					t.setPlaceholder(info.needsKey === "optional" ? "optional" : "required")
						.setValue(cfg.apiKey)
						.onChange(async (v) => {
							cfg.apiKey = v.trim();
							await save();
						});
				});
		}

		new Setting(containerEl)
			.setName(`Model${who}`)
			.setDesc(info.modelHint)
			.addText((t) =>
				t.setPlaceholder(info.defaultModel).setValue(cfg.model).onChange(async (v) => {
					cfg.model = v.trim() || info.defaultModel;
					await save();
				})
			);

		if (info.editableBaseUrl) {
			new Setting(containerEl)
				.setName(`Base URL${who}`)
				.setDesc("OpenAI-compatible endpoint, ending in /v1.")
				.addText((t) =>
					t.setPlaceholder(info.defaultBaseUrl).setValue(cfg.baseUrl).onChange(async (v) => {
						cfg.baseUrl = v.trim() || info.defaultBaseUrl;
						await save();
					})
				);
		}
	}

	private builtinSettings(containerEl: HTMLElement) {
		const dir = this.plugin.manifest.dir!;
		const status = new Setting(containerEl).setName("On-device reader").setDesc("Checking…");
		let dl: ButtonComponent | null = null;
		const describe = async () => {
			status.descEl.empty();
			const ok = await ocrIsDownloaded(this.app, dir);
			status.descEl.appendText(
				ok
					? "Downloaded. Converts offline, on this device, in about a second. "
					: `Not downloaded yet (about ${OCR_DOWNLOAD_MB} MB, once). It downloads on first use, or now. `
			);
			status.descEl.createEl("br");
			status.descEl.appendText(
				"Reads lines of handwriting, underlined headings, bullet lists and drawn tables. Uses PaddleOCR PP-OCRv5 (Apache-2.0). For math, messy handwriting or richer formatting, use a cloud model."
			);
			dl?.setDisabled(ok).setButtonText(ok ? "Downloaded" : "Download now");
			return ok;
		};
		status.addButton((b) =>
			(dl = b).setButtonText("Download now").onClick(async () => {
				b.setDisabled(true);
				try {
					await loadOcr(this.app, dir, (m) => {
						b.setButtonText(m.slice(0, 32));
					});
					await describe();
				} catch (e) {
					status.setDesc(`Failed: ${(e as Error).message}`);
					b.setDisabled(false).setButtonText("Retry");
				}
			})
		);
		status.addExtraButton((b) =>
			b
				.setIcon("trash-2")
				.setTooltip("Delete the downloaded model")
				.onClick(async () => {
					await ocrDelete(this.app, dir);
					await describe();
				})
		);
		void describe();
	}
}
