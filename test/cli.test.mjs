// Checks the command-line provider against stand-in programs that behave like
// Claude Code and Codex (argument checks included), so no real
// account is needed. A real run needs the program installed and signed in.
import { test } from "node:test";
import assert from "node:assert/strict";
import esbuild from "esbuild";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

globalThis.window = globalThis;
const dir = mkdtempSync(join(tmpdir(), "quill-cli-test-"));
const out = join(dir, "cli.mjs");
await esbuild.build({
	entryPoints: ["src/cli.ts"],
	bundle: true,
	format: "esm",
	platform: "node",
	outfile: out,
	logLevel: "silent",
	// Obsidian desktop exposes Node's require on window.
	banner: { js: 'import { createRequire } from "node:module"; window.require = createRequire(import.meta.url);' },
	plugins: [
		{
			name: "obsidian-stub",
			setup(b) {
				b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
				b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const Platform = { isDesktopApp: true };" }));
			},
		},
	],
});
const cli = await import(out);

/** Write an executable stand-in program and return its path. */
function fake(name, body) {
	const p = join(dir, name);
	writeFileSync(p, `#!/usr/bin/env node\n${body}`);
	chmodSync(p, 0o755);
	return p;
}

const PNG = Buffer.from("fake png bytes").toString("base64");
const opts = (tool, path, model = "") => ({ tool, path, model, systemPrompt: "Only Markdown, please." });

test("parseClaude: answer, sign-in error, old version, no result", () => {
	const ok = { code: 0, stderr: "", stdout: '{"type":"system"}\n{"type":"result","subtype":"success","is_error":false,"result":"# Hi"}\n' };
	assert.equal(cli.parseClaude(ok), "# Hi");
	const out = { code: 1, stderr: "", stdout: '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}' };
	assert.throws(() => cli.parseClaude(out), /isn't signed in/);
	const old = { code: 1, stderr: "error: unknown option '--safe-mode'", stdout: "" };
	assert.throws(() => cli.parseClaude(old), /claude update/);
	assert.throws(() => cli.parseClaude({ code: 2, stderr: "boom", stdout: "" }), /without an answer.*boom/);
});

test("Claude Code: image and instructions arrive, tools are off, answer comes back", async () => {
	const bin = fake(
		"claude",
		`const fs = require("fs");
const a = process.argv.slice(2);
const need = ["-p", "--input-format", "--output-format", "--tools", "--safe-mode", "--no-session-persistence", "--system-prompt-file"];
for (const n of need) if (!a.includes(n)) { console.error("missing " + n); process.exit(3); }
if (a[a.indexOf("--tools") + 1] !== "") { console.error("tools not empty"); process.exit(3); }
const sys = fs.readFileSync(a[a.indexOf("--system-prompt-file") + 1], "utf8");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const msg = JSON.parse(input.trim());
  const img = msg.message.content.find((c) => c.type === "image");
  const model = a.includes("--model") ? a[a.indexOf("--model") + 1] : "default";
  const text = "# " + sys + " | " + Buffer.from(img.source.data, "base64").toString() + " | " + model + " | cwd-empty:" + (fs.readdirSync(process.cwd()).join(","));
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }));
});`
	);
	const temps = () => readdirSync(tmpdir()).filter((f) => /^quill-[^c]/.test(f)).length;
	const before = temps();
	const md = await cli.cliTranscribe(opts("claude", bin, "haiku"), PNG);
	assert.equal(md, "# Only Markdown, please. | fake png bytes | haiku | cwd-empty:instructions.md");
	// Default model when none is set.
	assert.match(await cli.cliTranscribe(opts("claude", bin), PNG), /\| sonnet \|/);
	// The private temp folder is gone afterwards.
	assert.equal(temps(), before);
});

test("model names that look like options or shell syntax are refused", async () => {
	const bin = fake("claude-x", "process.exit(0)");
	await assert.rejects(cli.cliTranscribe(opts("claude", bin, "--dangerously-skip-permissions"), PNG), /doesn't look like a model/);
	await assert.rejects(cli.cliTranscribe(opts("claude", bin, "sonnet; rm -rf ~"), PNG), /doesn't look like a model/);
});

test("a missing program gives a clear message", async () => {
	await assert.rejects(cli.cliTranscribe(opts("claude", join(dir, "nope")), PNG), /not found at/);
	const d = await cli.describeCli("claude", join(dir, "nope"));
	assert.equal(d.ok, false);
});

test("Codex: image attached, read-only sandbox, prompt on stdin, last message read back", async () => {
	const bin = fake(
		"codex",
		`const fs = require("fs");
const a = process.argv.slice(2);
if (a[0] !== "exec") process.exit(3);
const val = (f) => a[a.indexOf(f) + 1];
if (val("--sandbox") !== "read-only" || !a.includes("--skip-git-repo-check") || !a.includes("--ephemeral") || a[a.length - 1] !== "-") { console.error("bad args " + a.join(" ")); process.exit(3); }
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const img = fs.readFileSync(val("--image"), "utf8");
  fs.writeFileSync(val("--output-last-message"), "# " + img + " | " + input.split("\\n")[0] + " | " + (a.includes("--model") ? val("--model") : "default"));
  console.log("some progress chatter");
});`
	);
	assert.equal(await cli.cliTranscribe(opts("codex", bin), PNG), "# fake png bytes | Only Markdown, please. | default");
	const failing = fake("codex-out", `console.error("Error: Not logged in. Run codex login"); process.exit(1);`);
	await assert.rejects(cli.cliTranscribe(opts("codex", failing), PNG), /Codex isn't signed in/);
});
