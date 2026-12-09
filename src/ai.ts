import { Platform, requestUrl, RequestUrlResponse } from "obsidian";
import type { QuillSettings } from "./settings";
import { CLIS, cliTranscribe } from "./cli";

export type ProviderId = "builtin" | "cli" | "anthropic" | "openai" | "openrouter" | "gemini" | "local";

interface ProviderInfo {
	label: string;
	defaultModel: string;
	defaultBaseUrl: string;
	editableBaseUrl: boolean;
	needsKey: "yes" | "optional" | "no";
	keyHint: string;
	modelHint: string;
	kind: "anthropic" | "openai" | "gemini" | "builtin" | "cli";
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
	builtin: {
		label: "Built-in, on this device (no key, works offline)",
		defaultModel: "PP-OCRv5 mobile",
		defaultBaseUrl: "",
		editableBaseUrl: false,
		needsKey: "no",
		keyHint: "",
		modelHint: "",
		kind: "builtin",
	},
	cli: {
		label: "AI app on this computer: Claude Code or Codex (no key)",
		defaultModel: "",
		defaultBaseUrl: "",
		editableBaseUrl: false,
		needsKey: "no",
		keyHint: "",
		modelHint: "",
		kind: "cli",
	},
	anthropic: {
		label: "Anthropic (Claude)",
		defaultModel: "claude-sonnet-5-5",
		defaultBaseUrl: "https://api.anthropic.com",
		editableBaseUrl: false,
		needsKey: "yes",
		keyHint: "Get one at console.anthropic.com.",
		modelHint: "e.g. claude-sonnet-5-5 (best), claude-haiku-5-5 (cheaper, faster).",
		kind: "anthropic",
	},
	openai: {
		label: "OpenAI",
		defaultModel: "gpt-4.1",
		defaultBaseUrl: "https://api.openai.com/v1",
		editableBaseUrl: true,
		needsKey: "yes",
		keyHint: "Get one at platform.openai.com.",
		modelHint: "Any vision-capable chat model.",
		kind: "openai",
	},
	openrouter: {
		label: "OpenRouter",
		defaultModel: "google/gemini-2.5-flash",
		defaultBaseUrl: "https://openrouter.ai/api/v1",
		editableBaseUrl: true,
		needsKey: "yes",
		keyHint: "Get one at openrouter.ai/keys.",
		modelHint: "Any vision model slug from openrouter.ai/models.",
		kind: "openai",
	},
	gemini: {
		label: "Google Gemini",
		defaultModel: "gemini-2.5-flash",
		defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
		editableBaseUrl: false,
		needsKey: "yes",
		keyHint: "Get one at aistudio.google.com.",
		modelHint: "e.g. gemini-2.5-flash or gemini-2.5-pro.",
		kind: "gemini",
	},
	local: {
		label: "Local / custom (Ollama, LM Studio, vLLM)",
		defaultModel: "qwen2.5vl",
		defaultBaseUrl: "http://localhost:11434/v1",
		editableBaseUrl: true,
		needsKey: "optional",
		keyHint: "Usually not needed for a local server.",
		modelHint: "A vision model your server has loaded (Ollama: qwen2.5vl, llama3.2-vision, gemma3).",
		kind: "openai",
	},
};

const USER_TEXT = "Transcribe this handwriting into Markdown.";

/** The provider this device uses: phones and tablets can't run command-line apps, so they use their own pick. */
export function activeProvider(settings: QuillSettings): ProviderId {
	if (settings.provider === "cli" && !Platform.isDesktopApp) return settings.mobileProvider === "cli" ? "builtin" : settings.mobileProvider;
	return settings.provider;
}

/** Short name for notices, e.g. "Claude Code" rather than the whole dropdown label. */
export function providerName(settings: QuillSettings): string {
	const id = activeProvider(settings);
	return id === "cli" ? CLIS[settings.cli.tool].label : PROVIDERS[id].label;
}

function errorFrom(res: RequestUrlResponse, label: string): Error {
	let msg = `HTTP ${res.status}`;
	try {
		const j = res.json as { error?: { message?: string } | string; message?: string } | null;
		const m: unknown = (typeof j?.error === "object" ? j.error.message : undefined) ?? j?.error ?? j?.message ?? msg;
		msg = typeof m === "string" ? m : JSON.stringify(m);
	} catch {
		if (res.text) msg = res.text.slice(0, 300);
	}
	return new Error(`${label}: ${msg}`);
}

/** Send a PNG (base64, no data: prefix) and return the model's Markdown. */
export async function transcribe(settings: QuillSettings, pngBase64: string, onProgress?: (msg: string) => void): Promise<string> {
	const id = activeProvider(settings);
	const info = PROVIDERS[id];
	if (info.kind === "builtin") throw new Error("The built-in reader works from strokes, not images.");
	if (info.kind === "cli") {
		const tool = settings.cli.tool;
		return cliTranscribe(
			{ tool, path: settings.cli.paths[tool] ?? "", model: settings.cli.models[tool] ?? "", systemPrompt: settings.systemPrompt },
			pngBase64,
			onProgress
		);
	}
	const cfg = settings.providers[id];
	if (info.needsKey === "yes" && !cfg.apiKey) throw new Error(`No API key set for ${info.label} (Settings → Quill).`);
	const model = cfg.model || info.defaultModel;
	const system = settings.systemPrompt;

	if (info.kind === "anthropic") {
		const res = await requestUrl({
			url: `${info.defaultBaseUrl}/v1/messages`,
			method: "POST",
			throw: false,
			headers: {
				"content-type": "application/json",
				"x-api-key": cfg.apiKey,
				"anthropic-version": "2023-06-01",
			},
			body: JSON.stringify({
				model,
				max_tokens: settings.maxTokens,
				system,
				messages: [
					{
						role: "user",
						content: [
							{ type: "image", source: { type: "base64", media_type: "image/png", data: pngBase64 } },
							{ type: "text", text: USER_TEXT },
						],
					},
				],
			}),
		});
		if (res.status >= 400) throw errorFrom(res, info.label);
		const blocks = ((res.json as { content?: { type: string; text?: string }[] } | null)?.content ?? []);
		return blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
	}

	if (info.kind === "gemini") {
		const res = await requestUrl({
			url: `${info.defaultBaseUrl}/models/${encodeURIComponent(model)}:generateContent`,
			method: "POST",
			throw: false,
			headers: { "content-type": "application/json", "x-goog-api-key": cfg.apiKey },
			body: JSON.stringify({
				system_instruction: { parts: [{ text: system }] },
				contents: [
					{
						role: "user",
						parts: [{ inline_data: { mime_type: "image/png", data: pngBase64 } }, { text: USER_TEXT }],
					},
				],
				generationConfig: { maxOutputTokens: settings.maxTokens },
			}),
		});
		if (res.status >= 400) throw errorFrom(res, info.label);
		const parts = (res.json as { candidates?: { content?: { parts?: { text?: string }[] } }[] } | null)?.candidates?.[0]?.content?.parts ?? [];
		return parts.map((p) => p.text ?? "").join("");
	}

	// OpenAI-compatible chat completions
	const base = (cfg.baseUrl || info.defaultBaseUrl).replace(/\/+$/, "");
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (cfg.apiKey) headers["authorization"] = `Bearer ${cfg.apiKey}`;
	if (id === "openrouter") {
		headers["HTTP-Referer"] = "https://obsidian.md";
		headers["X-Title"] = "Quill";
	}
	const res = await requestUrl({
		url: `${base}/chat/completions`,
		method: "POST",
		throw: false,
		headers,
		body: JSON.stringify({
			model,
			max_tokens: settings.maxTokens,
			messages: [
				{ role: "system", content: system },
				{
					role: "user",
					content: [
						{ type: "text", text: USER_TEXT },
						{ type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
					],
				},
			],
		}),
	});
	if (res.status >= 400) throw errorFrom(res, info.label);
	const content = (res.json as { choices?: { message?: { content?: string | { text?: string }[] } }[] } | null)?.choices?.[0]?.message?.content;
	if (Array.isArray(content)) return content.map((c: { text?: string }) => c.text ?? "").join("");
	return String(content ?? "");
}

/** Strip a wrapping ```markdown fence and surrounding whitespace. */
export function cleanMarkdown(s: string): string {
	let t = s.trim();
	const m = t.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
	if (m) t = m[1].trim();
	return t;
}

/** A small typed "Hello 42" image for testing a provider. */
export function makeTestCanvas(): HTMLCanvasElement {
	const c = createEl("canvas");
	c.width = 480;
	c.height = 160;
	const ctx = c.getContext("2d")!;
	ctx.fillStyle = "#fff";
	ctx.fillRect(0, 0, c.width, c.height);
	ctx.fillStyle = "#000";
	ctx.font = "italic 64px 'Bradley Hand', 'Segoe Script', cursive";
	ctx.fillText("Hello 42", 40, 105);
	return c;
}

export async function testProvider(settings: QuillSettings, onProgress?: (msg: string) => void): Promise<string> {
	const b64 = makeTestCanvas().toDataURL("image/png").split(",")[1];
	return cleanMarkdown(await transcribe(settings, b64, onProgress));
}
