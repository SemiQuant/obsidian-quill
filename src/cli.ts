/**
 * Convert with an AI command-line tool the user already has installed and
 * signed in to (Claude Code or Codex), so no API key is needed. (Gemini CLI
 * no longer serves Google subscriptions, only API keys, and the Gemini
 * provider already covers those.)
 *
 * Desktop only: it starts a program. Node's modules are loaded lazily so the
 * plugin still loads on iPad and Android, where they don't exist. Quill never
 * reads or handles the tool's sign-in; it runs the user's own unmodified
 * program, the same as typing the command in a terminal.
 */
import { Platform } from "obsidian";

export type CliId = "claude" | "codex";

export interface CliInfo {
	label: string;
	/** Program name looked up on PATH. */
	bin: string;
	/** Empty: let the tool use its own default model. */
	defaultModel: string;
	modelHint: string;
	signIn: string;
	install: string;
}

export const CLIS: Record<CliId, CliInfo> = {
	claude: {
		label: "Claude Code",
		bin: "claude",
		defaultModel: "sonnet",
		modelHint: "sonnet (default), opus or haiku, or a full model name. Uses your Claude plan's limits.",
		signIn: "Run claude in a terminal once and sign in with your Claude account.",
		install: "https://code.claude.com/docs/en/setup",
	},
	codex: {
		label: "Codex CLI (OpenAI)",
		bin: "codex",
		defaultModel: "",
		modelHint: "Leave empty for Codex's default, or name a model.",
		signIn: "Run codex in a terminal once and sign in with your ChatGPT account.",
		install: "https://github.com/openai/codex",
	},
};

/** Longest a conversion may take before the program is stopped. */
const TIMEOUT_MS = 180_000;
const USER_TEXT = "Transcribe this handwriting into Markdown.";

/* ------------------------------------------------------------------ */
/* Node access (desktop only)                                          */

// The few Node APIs used here, typed locally: Node's modules exist only in the desktop app, so nothing imports them.
interface Stream {
	on(ev: "data", cb: (d: Uint8Array) => void): void;
	destroy(): void;
}
interface ChildProcess {
	pid?: number;
	stdout: Stream | null;
	stderr: Stream | null;
	stdin: { on(ev: "error", cb: () => void): void; end(data: string): void } | null;
	on(ev: "error", cb: (e: Error) => void): void;
	on(ev: "close", cb: (code: number | null) => void): void;
	kill(signal: string): boolean;
}
interface SpawnOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	stdio?: string | string[];
	shell?: boolean;
	detached?: boolean;
	windowsHide?: boolean;
}
interface Node {
	cp: { spawn(cmd: string, args: string[], opts: SpawnOptions): ChildProcess };
	fs: {
		statSync(p: string): { isFile(): boolean };
		mkdtempSync(prefix: string): string;
		rmSync(p: string, opts: { recursive: boolean; force: boolean }): void;
		writeFileSync(p: string, data: string | Uint8Array): void;
		readFileSync(p: string, encoding: "utf8"): string;
	};
	os: { homedir(): string; tmpdir(): string };
	path: { join(...parts: string[]): string; basename(p: string): string; isAbsolute(p: string): boolean };
	process: {
		platform: string;
		env: Record<string, string | undefined>;
		kill(pid: number, signal: string): void;
	};
}

function node(): Node {
	if (!Platform.isDesktopApp) throw new Error("Command-line tools work only in Obsidian on a computer.");
	// Obsidian desktop provides window.require for Node's built-in modules.
	const r = (window as unknown as { require?: (m: string) => unknown }).require;
	if (!r) throw new Error("Command-line tools work only in Obsidian on a computer.");
	return {
		cp: r("child_process") as Node["cp"],
		fs: r("fs") as Node["fs"],
		os: r("os") as Node["os"],
		path: r("path") as Node["path"],
		process: r("process") as Node["process"],
	};
}

/** Collects a stream's bytes as UTF-8 text, keeping characters split across chunks whole. */
function textCollector(cap: number) {
	const dec = new TextDecoder();
	let text = "";
	return {
		add(d: Uint8Array) {
			if (text.length < cap) text += dec.decode(d, { stream: true });
		},
		get text() {
			return text;
		},
	};
}

/** base64 to bytes without Node's Buffer. */
function fromBase64(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

/* ------------------------------------------------------------------ */
/* Finding the program                                                  */

/** Variables worth taking from the user's shell besides PATH: where the tools keep their config, proxies, certificates and cloud setups. */
const SHELL_VARS = /^(PATH|CLAUDE_CONFIG_DIR|CLAUDE_CODE_\w+|ANTHROPIC_\w+|CODEX_\w+|OPENAI_\w+|AWS_\w+|CLOUD_ML_REGION|GOOGLE_APPLICATION_CREDENTIALS|(HTTPS?|ALL|NO)_PROXY|(https?|all|no)_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/;

let shellEnvCache: Promise<Record<string, string>> | null = null;

/**
 * The environment a terminal would have (PATH and the variables above). Apps
 * started from the Dock get a minimal PATH that misses Homebrew, npm and
 * version managers, so ask the user's login shell once. A lookup that fails is
 * not kept, so "Check again" retries it.
 */
export function shellEnv(): Promise<Record<string, string>> {
	if (!shellEnvCache) {
		const p = loadShellEnv();
		shellEnvCache = p;
		void p.then((env) => {
			if (!env.PATH && shellEnvCache === p) shellEnvCache = null;
		});
	}
	return shellEnvCache;
}

export function forgetShellEnv(): void {
	shellEnvCache = null;
}

/** Run the login shell and read `env -0` between markers; "" after 5 s whatever the shell does. */
function readShell(shell: string): Promise<string> {
	const { cp, process } = node();
	return new Promise((resolve) => {
		let out = "";
		let done = false;
		const finish = (v: string) => {
			if (done) return;
			done = true;
			window.clearTimeout(timer);
			try {
				if (child.pid) process.kill(-child.pid, "SIGKILL");
			} catch {
				/* already gone */
			}
			resolve(v);
		};
		// -i and -l so .zshrc / .bashrc additions (nvm, volta, asdf) count. No stdin, so an rc file that reads input can't wait for it;
		// its own process group, so the whole thing can be stopped.
		const child = cp.spawn(shell, ["-ilc", "printf __QUILL_ENV__; env -0; printf __QUILL_END__"], {
			stdio: ["ignore", "pipe", "ignore"],
			detached: true,
			windowsHide: true,
		});
		const timer = window.setTimeout(() => finish(""), 5000);
		const dec = new TextDecoder();
		child.stdout?.on("data", (d) => {
			out += dec.decode(d, { stream: true });
			const m = out.match(/__QUILL_ENV__([\s\S]*)__QUILL_END__/);
			if (m) finish(m[1]);
		});
		child.on("error", () => finish(""));
		child.on("close", () => finish(""));
	});
}

async function loadShellEnv(): Promise<Record<string, string>> {
	const { path, process } = node();
	const env: Record<string, string> = {};
	if (process.platform === "win32") return env;
	const fallback = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
	let shell = process.env.SHELL || fallback;
	// Shells that don't take -ilc the POSIX way (nushell, xonsh, elvish...): ask the system's own shell instead.
	if (!/^(zsh|bash|sh|dash|ksh|fish)$/.test(path.basename(shell))) shell = fallback;
	let raw = await readShell(shell);
	if (!raw && shell !== fallback) raw = await readShell(fallback);
	for (const entry of raw.split("\0")) {
		const i = entry.indexOf("=");
		if (i <= 0) continue;
		const k = entry.slice(0, i).replace(/^\s+/, "");
		if (SHELL_VARS.test(k)) env[k] = entry.slice(i + 1);
	}
	return env;
}

/** PATH to search: the shell's, Obsidian's own, then the usual install folders. */
export async function searchPath(): Promise<string> {
	const { os, path, process } = node();
	const home = os.homedir();
	const sep = process.platform === "win32" ? ";" : ":";
	const parts = [...((await shellEnv()).PATH ?? "").split(sep), ...(process.env.PATH ?? process.env.Path ?? "").split(sep)];
	if (process.platform === "win32") {
		const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
		const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
		parts.push(
			path.join(home, ".local", "bin"), // Claude Code's installer
			process.env.CODEX_INSTALL_DIR ?? "",
			path.join(local, "Programs", "OpenAI", "Codex", "bin"), // Codex's installer
			path.join(appData, "npm"),
			path.join(local, "Microsoft", "WinGet", "Links")
		);
	} else {
		parts.push(
			path.join(home, ".local", "bin"), // both tools' installers
			process.env.CODEX_INSTALL_DIR ?? "",
			"/opt/homebrew/bin",
			"/usr/local/bin",
			"/home/linuxbrew/.linuxbrew/bin",
			path.join(home, ".claude", "local"),
			path.join(home, ".npm-global", "bin"),
			path.join(home, ".bun", "bin"),
			path.join(home, ".volta", "bin")
		);
	}
	return [...new Set(parts.filter(Boolean))].join(sep);
}

/** A typed path: ~ means the home folder. */
function expandPath(p: string): string {
	const { os, path } = node();
	const t = p.trim();
	if (t === "~") return os.homedir();
	if (/^~[\\/]/.test(t)) return path.join(os.homedir(), t.slice(2));
	return t;
}

/** Full path of the tool's program, or null when it isn't installed. */
export async function findCli(id: CliId, override = ""): Promise<string | null> {
	const { fs, path, process } = node();
	const exists = (p: string) => {
		try {
			return fs.statSync(p).isFile();
		} catch {
			return false;
		}
	};
	if (override.trim()) {
		const p = expandPath(override);
		return path.isAbsolute(p) && exists(p) ? p : null;
	}
	const sep = process.platform === "win32" ? ";" : ":";
	const names = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""].map((e) => CLIS[id].bin + e) : [CLIS[id].bin];
	for (const dir of (await searchPath()).split(sep)) for (const n of names) if (exists(path.join(dir, n))) return path.join(dir, n);
	return null;
}

/** Obsidian installed as a Flatpak can't start programs from the rest of the system. */
export function inFlatpak(): boolean {
	return !!node().process.env.FLATPAK_ID;
}

/* ------------------------------------------------------------------ */
/* Running it                                                           */

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Windows runs npm's .cmd launchers only through cmd.exe, which re-parses arguments: allow only plain ones there. */
function cmdSafe(arg: string): string {
	if (/["%!^&|<>\r\n]/.test(arg) || /\\$/.test(arg)) throw new Error(`Can't pass "${arg}" to a Windows .cmd program safely.`);
	return `"${arg}"`;
}

/** Stop the program and anything it started (a launcher's child holds the output pipes too). */
function killTree(child: ChildProcess): void {
	const { cp, process } = node();
	if (!child.pid) return;
	try {
		if (process.platform === "win32") cp.spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
		else process.kill(-child.pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already gone */
		}
	}
}

async function run(bin: string, args: string[], cwd: string, input: string, signalNote: (s: string) => void): Promise<RunResult> {
	const { cp, process } = node();
	const env: Record<string, string | undefined> = { ...process.env };
	for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k]; // Windows spells it Path
	Object.assign(env, await shellEnv());
	env.PATH = await searchPath();
	const viaCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			// detached (POSIX): its own process group, so a timeout can stop everything it started.
			child = viaCmd
				? cp.spawn(cmdSafe(bin), args.map(cmdSafe), { cwd, env, shell: true, windowsHide: true })
				: cp.spawn(bin, args, { cwd, env, windowsHide: true, detached: process.platform !== "win32" });
		} catch (e) {
			return reject(e instanceof Error ? e : new Error(String(e)));
		}
		const stdout = textCollector(5_000_000);
		const stderr = textCollector(5_000_000);
		let settled = false;
		child.stdout?.on("data", (d) => stdout.add(d));
		child.stderr?.on("data", (d) => stderr.add(d));
		const timer = window.setTimeout(() => {
			if (settled) return;
			settled = true;
			signalNote("taking too long, stopping it");
			killTree(child);
			child.stdout?.destroy();
			child.stderr?.destroy();
			reject(new Error(`It took longer than ${TIMEOUT_MS / 60_000} minutes, so Quill stopped it.`));
		}, TIMEOUT_MS);
		child.on("error", (e) => {
			window.clearTimeout(timer);
			if (settled) return;
			settled = true;
			reject(e);
		});
		child.on("close", (code) => {
			window.clearTimeout(timer);
			if (settled) return;
			settled = true;
			resolve({ code, stdout: stdout.text, stderr: stderr.text });
		});
		child.stdin?.on("error", () => {}); // the program may exit before reading everything
		child.stdin?.end(input);
	});
}

/** A private temporary folder for one conversion, removed afterwards. */
async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
	const { fs, os, path } = node();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quill-"));
	try {
		return await fn(dir);
	} finally {
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* a program still holding a file (Windows): the system cleans its temp folder later */
		}
	}
}

function lastLines(s: string, n = 4): string {
	return s.trim().split(/\r?\n/).filter(Boolean).slice(-n).join(" ").slice(0, 400);
}

/** Turn a model name into an argument, refusing anything that looks like an option or shell syntax. */
function modelArg(model: string): string {
	const m = model.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]*$/.test(m)) throw new Error(`"${model}" doesn't look like a model name.`);
	return m;
}

export interface CliOptions {
	tool: CliId;
	path: string;
	model: string;
	systemPrompt: string;
}

/** Send a PNG (base64) to the tool and return its Markdown. */
export async function cliTranscribe(o: CliOptions, pngBase64: string, onProgress?: (msg: string) => void): Promise<string> {
	const info = CLIS[o.tool];
	const bin = await findCli(o.tool, o.path);
	if (!bin)
		throw new Error(
			o.path.trim()
				? `${info.label} not found at ${o.path.trim()} (Settings → Quill → Program path needs the full path).`
				: inFlatpak()
					? "Obsidian installed as a Flatpak can't start other programs. Use Obsidian's AppImage or .deb, or another provider."
					: `${info.label} isn't installed, or Quill can't find it. Install it, or set its path in Settings → Quill.`
		);
	onProgress?.(`asking ${info.label}…`);
	return withTempDir((dir) => {
		if (o.tool === "claude") return runClaude(bin, dir, o, pngBase64, onProgress);
		return runCodex(bin, dir, o, pngBase64, onProgress);
	});
}

async function runClaude(bin: string, dir: string, o: CliOptions, png: string, onProgress?: (m: string) => void): Promise<string> {
	const { fs, path } = node();
	const promptFile = path.join(dir, "instructions.md");
	fs.writeFileSync(promptFile, o.systemPrompt);
	const args = [
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
		// One answer, no tools, none of the user's own Claude Code setup (CLAUDE.md, hooks, plugins, MCP servers).
		"--tools", "",
		"--safe-mode",
		"--strict-mcp-config",
		"--disable-slash-commands",
		"--no-session-persistence",
		"--system-prompt-file", promptFile,
	];
	const model = o.model.trim() || CLIS.claude.defaultModel;
	if (model) args.push("--model", modelArg(model));
	const message = {
		type: "user",
		message: {
			role: "user",
			content: [
				{ type: "image", source: { type: "base64", media_type: "image/png", data: png } },
				{ type: "text", text: USER_TEXT },
			],
		},
		parent_tool_use_id: null,
	};
	const r = await run(bin, args, dir, JSON.stringify(message) + "\n", (m) => onProgress?.(m));
	return parseClaude(r);
}

/** Read Claude Code's stream-json output: the last "result" event holds the answer or the error. */
export function parseClaude(r: RunResult): string {
	type Result = { type?: string; subtype?: string; is_error?: boolean; result?: string };
	let result: Result | null = null;
	for (const line of r.stdout.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		try {
			const ev = JSON.parse(line) as Result | null;
			if (ev?.type === "result") result = ev;
		} catch {
			/* not JSON: ignore */
		}
	}
	const unknownOption = /unknown option|error: option/i.test(r.stderr);
	if (unknownOption) throw new Error(`Claude Code is too old for Quill: run "claude update" in a terminal. (${lastLines(r.stderr, 2)})`);
	if (!result) throw new Error(`Claude Code stopped without an answer (exit ${r.code}). ${lastLines(r.stderr || r.stdout)}`);
	const text = String(result.result ?? "");
	if (result.is_error || (result.subtype && result.subtype !== "success")) {
		if (/not logged in|\/login|authentication|invalid api key|oauth/i.test(text))
			throw new Error(`Claude Code isn't signed in. ${CLIS.claude.signIn}`);
		throw new Error(`Claude Code: ${text || result.subtype}`);
	}
	return text;
}

/** The instructions and the request as one prompt, for tools without a system-prompt option. */
function fullPrompt(o: CliOptions, extra = ""): string {
	return `${o.systemPrompt.trim()}\n\n${USER_TEXT}${extra}`;
}

function writePng(dir: string, png: string): string {
	const { fs, path } = node();
	const file = path.join(dir, "page.png");
	fs.writeFileSync(file, fromBase64(png));
	return file;
}

async function runCodex(bin: string, dir: string, o: CliOptions, png: string, onProgress?: (m: string) => void): Promise<string> {
	const { fs, path } = node();
	const image = writePng(dir, png);
	const answer = path.join(dir, "answer.md");
	const args = [
		"exec",
		// Read-only, never asks, no git repo needed: it only has to look at the image.
		"--sandbox", "read-only",
		"--skip-git-repo-check",
		"--ephemeral",
		// Defaults, not the user's config.toml or command rules, so nothing there widens what it may do.
		"--ignore-user-config",
		"--ignore-rules",
		"--color", "never",
		"--image", image,
		"--output-last-message", answer,
	];
	if (o.model.trim()) args.push("--model", modelArg(o.model));
	args.push("-"); // prompt on stdin
	const r = await run(bin, args, dir, fullPrompt(o), (m) => onProgress?.(m));
	let text = "";
	try {
		text = fs.readFileSync(answer, "utf8");
	} catch {
		/* no answer file: report below */
	}
	if (r.code !== 0 || !text.trim()) {
		const why = lastLines(r.stderr || r.stdout);
		if (/unexpected argument|unrecognized|unknown (option|argument)/i.test(why)) throw new Error(`Codex is too old for Quill: update it. (${why})`);
		if (/log ?in|not logged|unauthori[sz]ed|401|auth/i.test(why)) throw new Error(`Codex isn't signed in. ${CLIS.codex.signIn}`);
		throw new Error(`Codex stopped without an answer (exit ${r.code}). ${why}`);
	}
	return text;
}

/** true/false when the tool can say whether it is signed in (a string adds detail), null when it can't. */
async function signInState(id: CliId, bin: string, dir: string): Promise<boolean | string | null> {
	try {
		if (id === "claude") {
			// Exits 0 when signed in; prints JSON with authMethod. Quill reads only the method, never the account.
			const r = await run(bin, ["auth", "status", "--json"], dir, "", () => {});
			if (r.code !== 0) return false;
			const method = String((JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))) as { authMethod?: string } | null)?.authMethod ?? "");
			if (method === "claude.ai") return "Signed in with a Claude account.";
			if (/api_key/.test(method)) return "Signed in with an API key (billed per use, not your plan).";
			return "Signed in.";
		}
		if (id === "codex") {
			const r = await run(bin, ["login", "status"], dir, "", () => {});
			return r.code === 0 ? "Signed in." : false;
		}
	} catch {
		/* can't tell */
	}
	return null;
}

/** One line for the settings page: where the tool is, its version and whether it is signed in. */
export async function describeCli(id: CliId, override: string): Promise<{ ok: boolean; found: boolean; text: string }> {
	const info = CLIS[id];
	let bin: string | null;
	try {
		bin = await findCli(id, override);
	} catch (e) {
		return { ok: false, found: false, text: (e as Error).message };
	}
	if (!bin)
		return {
			ok: false,
			found: false,
			text: override.trim()
				? `Not found at ${override.trim()}. Give the full path to the program, or clear the field to search for it.`
				: inFlatpak()
					? "Obsidian is installed as a Flatpak, which can't start other programs. Use Obsidian's AppImage or .deb to use this."
					: `${info.label} not found on this computer.`,
		};
	return withTempDir(async (dir) => {
		let text: string;
		try {
			const r = await run(bin, ["--version"], dir, "", () => {});
			const v = lastLines(r.stdout || r.stderr, 1);
			if (r.code !== 0) return { ok: false, found: true, text: `Found ${bin}, but it didn't run: ${v}` };
			text = `Found ${bin}${v ? ` (${v})` : ""}.`;
		} catch (e) {
			return { ok: false, found: true, text: `Found ${bin}, but it didn't run: ${(e as Error).message}` };
		}
		const signedIn = await signInState(id, bin, dir);
		if (signedIn === false) return { ok: false, found: true, text: `${text} Not signed in. ${info.signIn}` };
		if (typeof signedIn === "string") text += ` ${signedIn}`;
		return { ok: true, found: true, text };
	});
}
