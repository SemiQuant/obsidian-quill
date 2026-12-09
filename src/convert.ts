import { MarkdownView, Notice, TFile, normalizePath } from "obsidian";
import type QuillPlugin from "./main";
import { activeProvider, cleanMarkdown, providerName, transcribe } from "./ai";
import { computeEdit } from "./blocks";
import { parse, serialize } from "./format";
import { renderPng } from "./render";
import { ocrConvert, readerId } from "./ocr/engine";
import { hashStrokes } from "./stroke";
import { InkDoc } from "./types";

const busy = new Set<string>();

/** Convert one ink file and place the Markdown according to settings. */
export async function convertInk(plugin: QuillPlugin, svgPath: string, sourcePath: string, force = false): Promise<boolean> {
	if (busy.has(svgPath)) return false;
	const { app, settings } = plugin;
	const file = app.vault.getAbstractFileByPath(svgPath);
	if (!(file instanceof TFile)) {
		new Notice(`Quill: file not found: ${svgPath}`);
		return false;
	}
	busy.add(svgPath);
	const notice = new Notice(`Quill: converting with ${providerName(settings)}…`, 0);
	try {
		const live = plugin.liveEmbed(svgPath);
		if (live) await live.flush();
		const doc: InkDoc = live ? live.doc : parse(await app.vault.read(file));
		const builtin = activeProvider(settings) === "builtin";
		// The built-in reader reads only pen strokes: highlighter alone is nothing to read (and no reason to download the model).
		if (!doc.strokes.some((s) => s.tool === "pen" || !builtin)) {
			new Notice("Quill: nothing written yet.");
			return false;
		}
		// A transcript from the built-in reader names the reader, so an updated reader reads the block again.
		const hash = builtin ? `${hashStrokes(doc.strokes)}:${readerId(plugin.manifest.version)}` : hashStrokes(doc.strokes);
		let md: string;
		if (!force && doc.transcript && doc.transcriptHash === hash) {
			md = doc.transcript;
		} else {
			const progress = (m: string) => notice.setMessage(`Quill: ${m}`);
			md = cleanMarkdown(
				builtin
					? await ocrConvert(app, plugin.manifest.dir!, doc, progress, plugin.manifest.version)
					: await transcribe(settings, renderPng(doc.strokes), progress)
			);
			if (!md) throw new Error("The model returned no text.");
			doc.transcript = md;
			doc.transcriptHash = hash;
			if (live) await live.flush(true);
			else await app.vault.modify(file, serialize(doc));
		}
		await placeOutput(plugin, svgPath, sourcePath, md);
		return true;
	} catch (e) {
		console.error("Quill", e);
		new Notice(`Quill: ${(e as Error).message}`, 10000);
		return false;
	} finally {
		notice.hide();
		busy.delete(svgPath);
	}
}

async function placeOutput(plugin: QuillPlugin, svgPath: string, sourcePath: string, md: string) {
	const { app, settings } = plugin;
	const mode = settings.outputMode;

	if (mode === "transcript") {
		new Notice("Quill: transcript saved in the ink file.");
		return;
	}

	if (mode === "newNote") {
		const src = app.vault.getAbstractFileByPath(sourcePath);
		const folder = src instanceof TFile ? src.parent?.path ?? "" : "";
		const baseName = svgPath.split("/").pop()!.replace(/\.svg$/i, "");
		let path = normalizePath(`${folder}/${baseName}.md`);
		const existing = app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFile) await app.vault.modify(existing, md);
		else await app.vault.create(path, md);
		new Notice(`Quill: wrote ${path}`);
		return;
	}

	const view = app.workspace
		.getLeavesOfType("markdown")
		.map((l) => l.view)
		.find((v): v is MarkdownView => v instanceof MarkdownView && v.file?.path === sourcePath);

	if (view) {
		const editor = view.editor;
		const edit = computeEdit(editor.getValue(), svgPath, md, mode);
		if (!edit) throw new Error("Could not find the handwriting block in the note.");
		editor.replaceRange(edit.insert, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to));
		return;
	}

	const note = app.vault.getAbstractFileByPath(sourcePath);
	if (!(note instanceof TFile)) throw new Error("Source note not found.");
	let found = true;
	await app.vault.process(note, (text) => {
		const edit = computeEdit(text, svgPath, md, mode);
		if (!edit) {
			found = false;
			return text;
		}
		return text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
	});
	if (!found) throw new Error("Could not find the handwriting block in the note.");
}
