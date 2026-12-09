/**
 * Built-in handwriting recognizer: PaddleOCR PP-OCRv5 mobile English text-line
 * recognition (Apache-2.0, 7.8 MB ONNX) on ONNX Runtime Web (WebAssembly, CPU).
 * The English model is half the size of the multilingual one and, with the
 * word correction, reads handwritten notes better (eval/README.md).
 * Model, character list and runtime are downloaded once into the plugin
 * folder, so they work offline afterwards and sync to other devices with the
 * vault. Every file is checked against a pinned size and SHA-256 before it is
 * saved and again when it is loaded.
 */
import { App, normalizePath, requestUrl } from "obsidian";
import * as ort from "onnxruntime-web/wasm";
import { InkDoc, LINE_H } from "../types";
import {
	DICT_PIN,
	MARK_PREFIX,
	MIN_DICT,
	MODEL_BASE,
	MODEL_NAME,
	MODEL_PIN,
	Pin,
	UsageMark,
	WASM_PINS,
	assetNames,
	checkAsset,
	filesToRemove,
	markName,
	wasmSimdSupported,
	wasmUrl,
} from "./assets";
import { inkToMarkdown, LayoutHints } from "./layout";
import { CanvasLike, OcrRuntime, Recognizer, parseDict } from "./recognizer";

const browserRuntime: OcrRuntime = {
	createCanvas: (w, h) => {
		const c = document.createElement("canvas");
		c.width = w;
		c.height = h;
		return c as unknown as CanvasLike;
	},
	Path2D: Path2D as unknown as OcrRuntime["Path2D"],
	Tensor: ort.Tensor as unknown as OcrRuntime["Tensor"],
};

const ORT_VERSION = ort.env.versions.web ?? "unknown";

export const OCR_DOWNLOAD_MB = 11; // over the network (runtime is served compressed)

/**
 * Names the reader in saved transcripts: a block converted by an older model
 * or plugin version is read again on the next Convert instead of reusing the
 * old transcript.
 */
export const readerId = (pluginVersion: string) => `builtin:${MODEL_NAME}:${pluginVersion}`;

type Progress = (msg: string) => void;

interface Assets {
	dir: string;
	model: string;
	dict: string;
	wasm: string;
}

/** Where the downloaded files live. Names carry the model and runtime version, so an update downloads its own files next to the old ones. */
function assetPaths(pluginDir: string): Assets {
	const dir = normalizePath(`${pluginDir}/ocr`);
	const n = assetNames(ORT_VERSION);
	return { dir, model: `${dir}/${n.model}`, dict: `${dir}/${n.dict}`, wasm: `${dir}/${n.wasm}` };
}

export async function ocrIsDownloaded(app: App, pluginDir: string): Promise<boolean> {
	const a = assetPaths(pluginDir);
	const ex = app.vault.adapter;
	return (await ex.exists(a.model)) && (await ex.exists(a.dict)) && (await ex.exists(a.wasm));
}

export async function ocrDelete(app: App, pluginDir: string): Promise<void> {
	await disposeOcr();
	const dir = normalizePath(`${pluginDir}/ocr`);
	if (await app.vault.adapter.exists(dir)) await app.vault.adapter.rmdir(dir, true);
}

const RESTART =
	"The on-device reader could not start. Restart Obsidian and try again; if it still fails, use Delete under On-device reader in Quill's settings, then restart and convert again.";

/** ONNX Runtime's WebAssembly start-up fails for the whole session once it has failed, so further tries only point to a restart. */
let runtimeBroken = false;

async function ensureAssets(app: App, pluginDir: string, onProgress?: Progress): Promise<Assets> {
	if (!wasmSimdSupported())
		throw new Error(
			"The on-device reader needs WebAssembly SIMD, which this device's browser engine lacks (iPadOS and iOS need 16.4 or later; Android needs an up-to-date Android System WebView, version 91 or later). Update the system, or choose a cloud model in Quill's settings."
		);
	const wasmPin = WASM_PINS[ORT_VERSION];
	if (!wasmPin) throw new Error(`No checksum is pinned for ONNX Runtime ${ORT_VERSION}; this build of Quill cannot download its reader.`);
	const a = assetPaths(pluginDir);
	const ex = app.vault.adapter;
	if (!(await ex.exists(a.dir))) await ex.mkdir(a.dir);
	/** Download, check against the pin, then save under a temporary name and rename, so a cut-off write never looks complete. */
	const fetchChecked = async (url: string, label: string, pin: Pin, wasm = false): Promise<ArrayBuffer> => {
		onProgress?.(`Downloading ${label}…`);
		const res = await requestUrl({ url, throw: false });
		if (res.status >= 400) throw new Error(`Download failed (${res.status}) for ${label}.`);
		const bytes = res.arrayBuffer;
		const bad = await checkAsset(bytes, pin, wasm);
		if (bad) throw new Error(`The downloaded ${label} is not the expected file: ${bad}. Check the network (a Wi-Fi sign-in page?) and try again.`);
		return bytes;
	};
	const save = async (path: string, data: ArrayBuffer | string) => {
		const tmp = `${path}.part`;
		if (await ex.exists(tmp)) await ex.remove(tmp);
		if (typeof data === "string") await ex.write(tmp, data);
		else await ex.writeBinary(tmp, data);
		if (await ex.exists(path)) await ex.remove(path);
		await ex.rename(tmp, path);
	};
	if (!(await ex.exists(a.wasm))) await save(a.wasm, await fetchChecked(wasmUrl(ORT_VERSION), "runtime (3 MB)", wasmPin, true));
	if (!(await ex.exists(a.dict))) {
		const yml = await fetchChecked(`${MODEL_BASE}/inference.yml`, "character list", DICT_PIN);
		await save(a.dict, JSON.stringify(parseDict(new TextDecoder().decode(yml))));
	}
	if (!(await ex.exists(a.model))) await save(a.model, await fetchChecked(`${MODEL_BASE}/inference.onnx`, "handwriting model (8 MB)", MODEL_PIN));
	return a;
}

interface Loaded {
	wasm: ArrayBuffer;
	model: ArrayBuffer;
	dict: string[];
}

/**
 * Read the stored files and check them again (a sync can leave a file cut
 * off or half written). Damaged files are removed; null if any was.
 */
async function readStored(app: App, a: Assets): Promise<Loaded | null> {
	const ex = app.vault.adapter;
	let ok = true;
	const binary = async (path: string, pin: Pin, wasm: boolean) => {
		const bytes = await ex.readBinary(path);
		const bad = await checkAsset(bytes, pin, wasm);
		if (!bad) return bytes;
		console.warn(`Quill: removing damaged ${path}: ${bad}`);
		await ex.remove(path);
		ok = false;
		return bytes;
	};
	const wasm = await binary(a.wasm, WASM_PINS[ORT_VERSION], true);
	const model = await binary(a.model, MODEL_PIN, false);
	let dict: unknown = null;
	try {
		dict = JSON.parse(await ex.read(a.dict));
	} catch {
		/* checked below */
	}
	if (!Array.isArray(dict) || dict.length < MIN_DICT || !dict.every((c) => typeof c === "string")) {
		console.warn(`Quill: removing damaged ${a.dict}`);
		await ex.remove(a.dict);
		ok = false;
	}
	return ok ? { wasm, model, dict: dict as string[] } : null;
}

let loading: Promise<Recognizer> | null = null;

export function loadOcr(app: App, pluginDir: string, onProgress?: Progress, pluginVersion?: string): Promise<Recognizer> {
	if (loading) return loading;
	loading = (async () => {
		if (runtimeBroken) throw new Error(RESTART);
		let a = await ensureAssets(app, pluginDir, onProgress);
		onProgress?.("Loading handwriting model…");
		let files = await readStored(app, a);
		if (!files) {
			// Damaged files were removed: download them once more.
			a = await ensureAssets(app, pluginDir, onProgress);
			files = await readStored(app, a);
			if (!files) throw new Error("The reader files keep arriving damaged. Check the network and try again later.");
		}
		const { wasm, model, dict } = files;
		ort.env.wasm.wasmBinary = wasm;
		ort.env.wasm.numThreads = 1;
		ort.env.wasm.proxy = false;
		ort.env.logLevel = "error";
		let session: ort.InferenceSession;
		try {
			session = await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ["wasm"], logSeverityLevel: 3 });
		} catch (e) {
			// The files were checked, so this is the runtime itself failing to start, which sticks until restart.
			runtimeBroken = true;
			console.error("Quill: ONNX Runtime failed to start", e);
			throw new Error(RESTART);
		}
		const rec = new Recognizer(session, dict, browserRuntime);
		await checkModelClasses(rec, dict.length);
		if (pluginVersion) void cleanUpOldVersions(app, a, pluginVersion);
		return rec;
	})();
	loading.catch(() => (loading = null));
	return loading;
}

/** The model must have one output class per character plus the CTC blank, or every reading is garbage. */
async function checkModelClasses(rec: Recognizer, dictLength: number): Promise<void> {
	const W = 32, data = new Float32Array(3 * 48 * W).fill(1);
	const out = await rec.session.run({ [rec.session.inputNames[0]]: new ort.Tensor("float32", data, [1, 3, 48, W]) });
	const C = out[rec.session.outputNames[0]].dims[2];
	if (C !== dictLength + 1) throw new Error(`The handwriting model and its character list do not match (${C} classes for ${dictLength} characters). Use Delete in Quill's settings and convert again.`);
}

/**
 * Note which files this version uses, then remove files only older plugin
 * versions used, once no device has used them for a month (see
 * filesToRemove). Best effort: a failure here never stops a conversion.
 */
async function cleanUpOldVersions(app: App, a: Assets, version: string): Promise<void> {
	try {
		const ex = app.vault.adapter;
		const now = Date.now();
		const keep = [a.model, a.dict, a.wasm].map((p) => p.slice(a.dir.length + 1));
		const markPath = `${a.dir}/${markName(version)}`;
		const own: UsageMark | null = (await ex.exists(markPath)) ? JSON.parse(await ex.read(markPath)) : null;
		// Refresh the mark at most daily, so it does not churn the sync.
		if (!own || now - own.lastUsed > 24 * 3600 * 1000 || own.files.join() !== keep.join())
			await ex.write(markPath, JSON.stringify({ version, files: keep, lastUsed: now } satisfies UsageMark));
		const listing = await ex.list(a.dir);
		const files: { name: string; mtime: number }[] = [];
		const marks: UsageMark[] = [];
		for (const p of listing.files) {
			const name = p.slice(p.lastIndexOf("/") + 1);
			const st = await ex.stat(p);
			files.push({ name, mtime: st?.mtime ?? now });
				if (name.startsWith(MARK_PREFIX) && name.endsWith(".json"))
				try {
					const m = JSON.parse(await ex.read(p)) as UsageMark;
					if (typeof m.version === "string" && Array.isArray(m.files) && typeof m.lastUsed === "number") marks.push(m);
				} catch {
					/* a half-synced mark: leave it */
				}
		}
		for (const name of filesToRemove(version, keep, files, marks, now)) await ex.remove(`${a.dir}/${name}`);
	} catch (e) {
		console.warn("Quill: could not clean up old reader files", e);
	}
}

export async function disposeOcr(): Promise<void> {
	const p = loading;
	loading = null;
	if (!p) return;
	try {
		const r = await p;
		await r.session.release?.();
	} catch {
		/* never loaded */
	}
}

/** Convert ink to Markdown on this device. Writing pages are ruled every LINE_H, which tells blank lines apart. */
export async function ocrConvert(
	app: App,
	pluginDir: string,
	doc: Pick<InkDoc, "strokes" | "type">,
	onProgress?: Progress,
	pluginVersion?: string
): Promise<string> {
	const pen = doc.strokes.filter((s) => s.tool === "pen");
	if (!pen.length) return "";
	const rec = await loadOcr(app, pluginDir, onProgress, pluginVersion);
	onProgress?.("Reading handwriting on this device…");
	const hints: LayoutHints = { ruledPitch: doc.type === "writing" ? LINE_H : undefined };
	return inkToMarkdown(pen, (s, o) => rec.strokes(s, o), hints);
}

/** Read a ready-made image (used by "Test"). */
export async function ocrCanvas(app: App, pluginDir: string, c: HTMLCanvasElement, onProgress?: Progress): Promise<string> {
	return (await (await loadOcr(app, pluginDir, onProgress)).canvas(c as unknown as CanvasLike)).text;
}
