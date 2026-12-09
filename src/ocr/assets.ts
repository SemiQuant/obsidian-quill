/**
 * What the built-in reader downloads, how each file is checked, and which old
 * files may be removed. Pure module (no Obsidian, no DOM): the engine does the
 * file I/O, the tests run this directly.
 */

/** Pinned revision of the model repository; eval/run.mjs uses the same one. */
export const MODEL_REV = "3fafbc3b5dcf93dd72add9f48368be8a3a2cd33b";
export const MODEL_BASE = `https://huggingface.co/PaddlePaddle/en_PP-OCRv5_mobile_rec_onnx/resolve/${MODEL_REV}`;
export const MODEL_NAME = `en-ppocrv5-mobile-rec-${MODEL_REV.slice(0, 8)}`;

export interface Pin {
	size: number;
	sha256: string;
}

/** The model and character list at MODEL_REV. */
export const MODEL_PIN: Pin = { size: 7848423, sha256: "b5f833dfc5d0eb71da397b4efa06ebeee9b431b690a47d6af40d77d8eabc557f" };
export const DICT_PIN: Pin = { size: 3964, sha256: "27e91d0582f40168aa218303c76e184bc78fa7a5d105aad0cfbad8458b441067" };
/** ONNX Runtime Web's WebAssembly engine, by the onnxruntime-web version bundled in main.js (a test checks it against node_modules). */
export const WASM_PINS: Record<string, Pin> = {
	"1.31.1": { size: 14848852, sha256: "4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d" },
};

/** The character list has about 400 entries; anything far shorter is not one. */
export const MIN_DICT = 90;

export const wasmUrl = (ortVersion: string) => `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ortVersion}/dist/ort-wasm-simd-threaded.wasm`;

/** File names in the plugin's ocr folder. Names carry the model revision and runtime version. */
export function assetNames(ortVersion: string): { model: string; dict: string; wasm: string } {
	return { model: `${MODEL_NAME}.onnx`, dict: `${MODEL_NAME}.dict.json`, wasm: `ort-wasm-simd-threaded-${ortVersion}.wasm` };
}

export async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const digest = await crypto.subtle.digest("SHA-256", view as Uint8Array<ArrayBuffer>);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];

/**
 * Why a downloaded or stored file is not the pinned one (null when it is).
 * A captive-portal page or a cut-off download fails here instead of being
 * saved and synced.
 */
export async function checkAsset(bytes: ArrayBuffer | Uint8Array, pin: Pin | undefined, wasm = false): Promise<string | null> {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	if (!pin) return "no checksum is known for this file";
	if (wasm && !WASM_MAGIC.every((b, i) => view[i] === b)) return "it is not a WebAssembly file (a sign-in or error page?)";
	if (view.byteLength !== pin.size) return `it has ${view.byteLength} bytes instead of ${pin.size}`;
	// Web Crypto is there in every Obsidian app; without it the size and magic checks above still hold.
	if (typeof crypto === "undefined" || !crypto.subtle) return null;
	if ((await sha256Hex(view)) !== pin.sha256) return "its checksum does not match";
	return null;
}

/**
 * A minimal module using a WebAssembly SIMD instruction. ONNX Runtime Web ships
 * only a SIMD build, which Safari and iPadOS support from 16.4.
 */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);

export function wasmSimdSupported(): boolean {
	try {
		return typeof WebAssembly === "object" && WebAssembly.validate(SIMD_PROBE);
	} catch {
		return false;
	}
}

// ---------- cleaning up files of other versions ----------

/** Written by each plugin version that loads the reader: which files it uses, and when it last did. */
export interface UsageMark {
	version: string;
	files: string[];
	lastUsed: number; // ms since epoch
}

export const MARK_PREFIX = "used-by-";
export const markName = (version: string) => `${MARK_PREFIX}${version}.json`;

/** Files of another version are only removed once no device has used them for this long. */
export const STALE_MS = 30 * 24 * 3600 * 1000;

/** Compare dotted version numbers (1.10.0 > 1.9.2); missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
	const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0), pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
	return 0;
}

const ASSET = /\.(onnx|wasm|dict\.json|yml|part)$/;

/**
 * Which files in the ocr folder the running version may delete. Only files of
 * older plugin versions go, and only when no device has used that version for
 * STALE_MS (by its usage mark, or for files no mark claims, by the file's own
 * age). A device still on an older version keeps its files, so two synced
 * devices on different versions never delete each other's downloads back and
 * forth. Files a newer version claims are never touched.
 */
export function filesToRemove(
	running: string,
	keep: string[],
	files: { name: string; mtime: number }[],
	marks: UsageMark[],
	now: number
): string[] {
	const protect = new Set(keep);
	const claimed = new Set<string>();
	for (const m of marks) {
		for (const f of m.files) claimed.add(f);
		const older = compareVersions(m.version, running) < 0;
		if (!older || now - m.lastUsed < STALE_MS) for (const f of m.files) protect.add(f);
	}
	const out: string[] = [];
	for (const f of files) {
		if (protect.has(f.name)) continue;
		if (f.name.startsWith(MARK_PREFIX)) {
			const m = marks.find((x) => markName(x.version) === f.name);
			if (m && compareVersions(m.version, running) < 0 && now - m.lastUsed >= STALE_MS) out.push(f.name);
			continue;
		}
		if (!ASSET.test(f.name)) continue;
		if (claimed.has(f.name) || now - f.mtime >= STALE_MS) out.push(f.name);
	}
	return out;
}
