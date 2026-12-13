// Native OpenRouter transport. No `openai` package, no SDK: one explicit
// OpenAI-compatible chat-completions request, built and parsed here.
//
// Two response modes:
//   - non-streaming: Obsidian's `requestUrl` (no CORS problems on desktop)
//   - streaming: `fetch` + ReadableStream, parsing fragmented SSE events
//
// Everything in this file is pure TypeScript with injected IO, so it runs
// under `node --test` against local mock endpoints with no credentials.

import { contextLimitForModel, OPENROUTER_DEFAULT_BASE_URL } from "./models.ts";
import {
	contextBudget,
	estimateMessagesTokens,
	truncateToTokens,
} from "./tokenizer.ts";

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
	role: ChatRole;
	content: string;
}

export interface RequestUrlResult {
	status: number;
	text: string;
}

export type RequestUrlLike = (request: {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
}) => Promise<RequestUrlResult>;

export interface FetchLike {
	(
		url: string,
		init: {
			method: string;
			headers: Record<string, string>;
			body: string;
		}
	): Promise<{
		status: number;
		text(): Promise<string>;
		body?: ReadableStream<Uint8Array> | null;
		headers?: { get(name: string): string | null };
	}>;
}

export interface OpenRouterClientOptions {
	apiKey: string;
	model: string;
	baseUrl?: string;
	requireZdr?: boolean;
	maxResponseTokens?: number;
	temperature?: number;
	maxInputTokens?: number;
	requestUrl?: RequestUrlLike;
	fetchImpl?: FetchLike;
}

export interface HttpRequestSpec {
	url: string;
	method: "POST";
	headers: Record<string, string>;
	body: string;
}

export interface OpenRouterErrorShape {
	status: number;
	message: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function normalizeBaseUrl(baseUrl: string | undefined): string {
	const value = (baseUrl || OPENROUTER_DEFAULT_BASE_URL).trim();
	return value.replace(/\/+$/, "");
}

export function chatCompletionsUrl(baseUrl: string | undefined): string {
	return `${normalizeBaseUrl(baseUrl)}/chat/completions`;
}

/** True for OpenRouter endpoints; provider routing must not leak to other gateways. */
export function isOpenRouterEndpoint(baseUrl: string | undefined): boolean {
	const url = normalizeBaseUrl(baseUrl);
	try {
		const host = new URL(url).hostname.toLowerCase();
		return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
	} catch {
		return false;
	}
}

/** External endpoints must be HTTPS; plain HTTP is allowed only for local gateways (Ollama). */
export function validateBaseUrl(baseUrl: string | undefined): string {
	const url = normalizeBaseUrl(baseUrl);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`Invalid base URL: ${url}`);
	}
	if (parsed.protocol === "https:") return url;
	if (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname)) return url;
	throw new Error(
		"Base URL must use HTTPS (plain HTTP is only allowed for localhost)"
	);
}

/**
 * OpenRouter privacy routing. Zero data retention (ZDR) defaults to on: no
 * prompt training and no retention. It is only sent to OpenRouter itself, never
 * to another OpenAI-compatible gateway.
 */
export function providerPreferences(
	requireZdr: boolean,
	baseUrl?: string
): { data_collection: "deny"; zdr: true } | undefined {
	if (!requireZdr || !isOpenRouterEndpoint(baseUrl)) return undefined;
	return { data_collection: "deny", zdr: true };
}

export interface ChatRequestBodyInput {
	model: string;
	messages: ChatMessage[];
	stream: boolean;
	requireZdr?: boolean;
	baseUrl?: string;
	maxResponseTokens?: number;
	temperature?: number;
	isJSON?: boolean;
}

export function buildChatRequestBody(
	input: ChatRequestBodyInput
): Record<string, unknown> {
	const body: Record<string, unknown> = {
		model: input.model,
		messages: input.messages,
		stream: input.stream,
	};
	const provider = providerPreferences(
		input.requireZdr !== false,
		input.baseUrl
	);
	if (provider) body.provider = provider;
	if (input.maxResponseTokens && input.maxResponseTokens > 0) {
		body.max_tokens = input.maxResponseTokens;
	}
	if (typeof input.temperature === "number") {
		body.temperature = input.temperature;
	}
	if (input.isJSON) {
		body.response_format = { type: "json_object" };
	}
	return body;
}

export function buildRequestSpec(
	options: Pick<OpenRouterClientOptions, "apiKey" | "baseUrl">,
	body: Record<string, unknown>
): HttpRequestSpec {
	if (!options.apiKey || !options.apiKey.trim()) {
		throw new Error("OpenRouter API key is not set");
	}
	return {
		url: chatCompletionsUrl(options.baseUrl),
		method: "POST",
		headers: {
			Authorization: `Bearer ${options.apiKey.trim()}`,
			"Content-Type": "application/json",
			Accept: "application/json",
		},
		body: JSON.stringify(body),
	};
}

/** Remove anything that looks like a credential before it reaches a Notice or a log. */
export function redactErrorMessage(text: string): string {
	return String(text || "")
		.replace(/sk-or-v1-[A-Za-z0-9_-]+/g, "[redacted-key]")
		.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted-key]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 300);
}

const STATUS_HINTS: Record<number, string> = {
	400: "bad request",
	401: "unauthorized (check your OpenRouter API key)",
	402: "insufficient credits (top up or lower your spending)",
	403: "forbidden (check key permissions or model access)",
	404: "model not found (check the model id)",
	408: "request timeout",
	429: "rate limited (retry later or lower concurrency)",
};

export function sanitizeHttpError(status: number, bodyText: string): OpenRouterErrorShape {
	const hint =
		STATUS_HINTS[status] ||
		(status >= 500 ? "upstream error (provider unavailable)" : "request failed");
	const detail = redactErrorMessage(extractErrorDetail(bodyText));
	return {
		status,
		message: `OpenRouter ${status}: ${hint}${detail ? ` - ${detail}` : ""}`,
	};
}

function extractErrorDetail(bodyText: string): string {
	if (!bodyText) return "";
	try {
		const parsed = JSON.parse(bodyText);
		const error = parsed && (parsed.error || parsed);
		const message =
			typeof error?.message === "string" ? error.message : undefined;
		return message || "";
	} catch {
		return bodyText.slice(0, 200);
	}
}

export function httpError(status: number, bodyText: string): Error {
	return new Error(sanitizeHttpError(status, bodyText).message);
}

/** Content can be a string or an array of typed parts depending on the model. */
export function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (typeof part === "string") return part;
				if (part && typeof part === "object" && "text" in part) {
					const text = (part as { text?: unknown }).text;
					return typeof text === "string" ? text : "";
				}
				return "";
			})
			.join("");
	}
	return "";
}

export function parseCompletion(bodyText: string): string {
	let parsed: any;
	try {
		parsed = JSON.parse(bodyText);
	} catch {
		throw new Error(
			`Malformed response from OpenRouter: ${redactErrorMessage(bodyText)}`
		);
	}
	const choice = parsed?.choices?.[0];
	if (!choice) {
		throw new Error("OpenRouter response contained no choices");
	}
	if (choice.message?.refusal) {
		throw new Error(`Model refused: ${redactErrorMessage(choice.message.refusal)}`);
	}
	const text = contentToText(choice.message?.content);
	if (!text) {
		throw new Error("OpenRouter response contained no text content");
	}
	return text;
}

/** Incremental SSE parser: survives events split across chunks and CRLF. */
export class SseParser {
	private buffer = "";
	private done = false;

	push(chunk: string): string[] {
		this.buffer += chunk.replace(/\r\n/g, "\n");
		const events: string[] = [];
		let separator = this.buffer.indexOf("\n\n");
		while (separator !== -1) {
			const raw = this.buffer.slice(0, separator);
			this.buffer = this.buffer.slice(separator + 2);
			const data = raw
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).replace(/^ /, ""))
				.join("\n");
			if (data) {
				if (data.trim() === "[DONE]") {
					this.done = true;
					events.push("[DONE]");
				} else {
					events.push(data);
				}
			}
			separator = this.buffer.indexOf("\n\n");
		}
		return events;
	}

	get isDone(): boolean {
		return this.done;
	}
}

export function extractDelta(payload: string): string {
	let parsed: any;
	try {
		parsed = JSON.parse(payload);
	} catch {
		throw new Error(
			`Malformed SSE event from OpenRouter: ${redactErrorMessage(payload)}`
		);
	}
	if (parsed?.error) {
		throw new Error(
			`OpenRouter stream error: ${redactErrorMessage(
				parsed.error.message || JSON.stringify(parsed.error)
			)}`
		);
	}
	return contentToText(parsed?.choices?.[0]?.delta?.content);
}

export interface StreamOptions {
	onDelta: (delta: string) => void;
}

export interface NonStreamOptions {
	isJSON?: boolean;
}

export interface OpenRouterClient {
	getResponse(
		messages: ChatMessage[],
		options?: NonStreamOptions
	): Promise<{ text: string; json?: any; request: HttpRequestSpec; usage?: unknown }>;
	streamResponse(messages: ChatMessage[], stream: StreamOptions): Promise<HttpRequestSpec>;
	contextLimit(): number;
}

const DEFAULT_REQUEST_URL: RequestUrlLike = async (request) => {
	const response = await (globalThis as any).fetch(request.url, {
		method: request.method,
		headers: request.headers,
		body: request.body,
	});
	return { status: response.status, text: await response.text() };
};

export function createOpenRouterClient(
	options: OpenRouterClientOptions
): OpenRouterClient {
	const baseUrl = validateBaseUrl(options.baseUrl);
	const requireZdr = options.requireZdr !== false;
	const requestUrl = options.requestUrl || DEFAULT_REQUEST_URL;
	const fetchImpl =
		options.fetchImpl ||
		((globalThis as any).fetch?.bind(globalThis) as FetchLike | undefined);
	if (!fetchImpl) {
		throw new Error("No fetch implementation available for streaming");
	}

	return {
		async getResponse(messages, requestOptions = {}) {
			const spec = buildRequestSpec(
				{ apiKey: options.apiKey, baseUrl },
				buildChatRequestBody({
					model: options.model,
					messages,
					stream: false,
					requireZdr,
					baseUrl,
					maxResponseTokens: options.maxResponseTokens,
					temperature: options.temperature,
					isJSON: requestOptions.isJSON,
				})
			);
			const response = await requestUrl(spec);
			if (response.status < 200 || response.status >= 300) {
				throw httpError(response.status, response.text);
			}
			const text = parseCompletion(response.text);
			if (requestOptions.isJSON) {
				return { text, json: JSON.parse(text), request: spec };
			}
			return { text, request: spec };
		},

		async streamResponse(messages, stream) {
			const spec = buildRequestSpec(
				{ apiKey: options.apiKey, baseUrl },
				buildChatRequestBody({
					model: options.model,
					messages,
					stream: true,
					requireZdr,
					baseUrl,
					maxResponseTokens: options.maxResponseTokens,
					temperature: options.temperature,
				})
			);
			const response = await fetchImpl(spec.url, {
				method: spec.method,
				headers: { ...spec.headers, Accept: "text/event-stream" },
				body: spec.body,
			});
			if (response.status < 200 || response.status >= 300) {
				const bodyText = await response.text();
				throw httpError(response.status, bodyText);
			}
			const parser = new SseParser();
			if (!response.body) {
				const text = await response.text();
				for (const event of parser.push(`${text}\n\n`)) {
					if (event !== "[DONE]") stream.onDelta(extractDelta(event));
				}
				return spec;
			}
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			try {
				while (!parser.isDone) {
					const { value, done } = await reader.read();
					if (done) break;
					const chunk = decoder.decode(value, { stream: true });
					for (const event of parser.push(chunk)) {
						if (event === "[DONE]") break;
						const delta = extractDelta(event);
						if (delta) stream.onDelta(delta);
					}
				}
			} finally {
				reader.releaseLock?.();
			}
			return spec;
		},

		contextLimit() {
			return contextLimitForModel(options.model);
		},
	};
}

/**
 * Budget a message list for a model: truncates the oldest content that does not
 * fit, keeping the system message and the final user message.
 */
export function fitMessagesToContext(
	messages: ChatMessage[],
	model: string,
	maxInputTokens = 0
): { messages: ChatMessage[]; tokenCount: number } {
	const limit = contextLimitForModel(model);
	const budget = contextBudget(limit, maxInputTokens, 0);
	const result: ChatMessage[] = [];
	let used = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		const cost = estimateMessagesTokens([message]);
		const remaining = budget.limit - used;
		if (cost <= remaining) {
			result.unshift(message);
			used += cost;
			continue;
		}
		if (remaining > 0) {
			const text = truncateToTokens(message.content, remaining - 4);
			if (text) {
				result.unshift({ role: message.role, content: text });
				used += estimateMessagesTokens([{ content: text }]);
			}
		}
		break;
	}
	return { messages: result, tokenCount: estimateMessagesTokens(result) };
}
