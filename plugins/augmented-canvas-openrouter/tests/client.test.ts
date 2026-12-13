// C1: native OpenRouter transport. Local mock HTTP/SSE endpoints only: no
// credentials, no spend. Covers URL/headers, free-text models, non-stream
// parsing, fragmented SSE and [DONE], ZDR defaults, and sanitized errors.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
	buildChatRequestBody,
	chatCompletionsUrl,
	createOpenRouterClient,
	extractDelta,
	isOpenRouterEndpoint,
	parseCompletion,
	providerPreferences,
	redactErrorMessage,
	sanitizeHttpError,
	SseParser,
	validateBaseUrl,
	type HttpRequestSpec,
} from "../src/llm/openrouterClient.ts";

const KEY = "sk-or-v1-test-key-0123456789";

function jsonResponse(content: unknown): string {
	return JSON.stringify({
		id: "gen-1",
		choices: [{ index: 0, message: { role: "assistant", content } }],
		usage: { prompt_tokens: 11, completion_tokens: 5 },
	});
}

async function withServer(
	handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
	const server = http.createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const url = `http://127.0.0.1:${address.port}`;
	return {
		url,
		close: () =>
			new Promise<void>((resolve, reject) => {
				(server as any).closeAllConnections?.();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

function readBody(req: http.IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let data = "";
		req.on("data", (chunk) => (data += chunk));
		req.on("end", () => resolve(data));
	});
}

test("C1: non-streaming request URL, headers, free-text model and ZDR body", async () => {
	let spec: any = null;
	const client = createOpenRouterClient({
		apiKey: KEY,
		baseUrl: "https://openrouter.ai/api/v1/",
		model: "some-vendor/free-text-model-7b",
		requireZdr: true,
		maxResponseTokens: 64,
		temperature: 0.2,
		requestUrl: async (request) => {
			spec = request as HttpRequestSpec;
			return { status: 200, text: jsonResponse("hello there") };
		},
	});

	const result = await client.getResponse([
		{ role: "system", content: "be brief" },
		{ role: "user", content: "hi" },
	]);

	assert.ok(spec);
	assert.equal(spec.url, "https://openrouter.ai/api/v1/chat/completions");
	assert.equal(spec.method, "POST");
	assert.equal(spec.headers.Authorization, `Bearer ${KEY}`);
	assert.equal(spec.headers["Content-Type"], "application/json");
	const body = JSON.parse(spec.body);
	assert.equal(body.model, "some-vendor/free-text-model-7b");
	assert.equal(body.stream, false);
	assert.equal(body.max_tokens, 64);
	assert.equal(body.temperature, 0.2);
	assert.deepEqual(body.provider, { data_collection: "deny", zdr: true });
	assert.deepEqual(body.messages, [
		{ role: "system", content: "be brief" },
		{ role: "user", content: "hi" },
	]);
	assert.equal(result.text, "hello there");
});

test("C1: SSE streaming reassembles fragmented events and stops at [DONE]", async () => {
	let seenBody = "";
	const chunks = [
		'data: {"choices":[{"delta":{"content":"Hel',
		'lo"}}]}\n\n',
		'data: {"choices":[{"delta":{"con',
		'tent":" world"}}]}\n\n',
		'data: {"choices":[{"delta":{"content":"!"}}]}\n\n',
		"data: [DONE]\n\n",
	];
	const server = await withServer(async (req, res) => {
		seenBody = await readBody(req);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const chunk of chunks) {
			res.write(chunk);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		res.end();
	});

	try {
		const client = createOpenRouterClient({
			apiKey: KEY,
			baseUrl: `${server.url}/v1`,
			model: "any/model",
			requireZdr: true,
		});
		const deltas: string[] = [];
		await client.streamResponse(
			[{ role: "user", content: "say hello" }],
			{ onDelta: (delta) => deltas.push(delta) }
		);

		assert.equal(deltas.join(""), "Hello world!");
		const body = JSON.parse(seenBody);
		assert.equal(body.stream, true);
		// A local gateway is not OpenRouter, so OpenRouter routing fields are not sent.
		assert.equal("provider" in body, false);
	} finally {
		await server.close();
	}
});

test("C1: streaming sends ZDR provider preferences to OpenRouter", async () => {
	let captured: any = null;
	const events = [
		'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
		"data: [DONE]\n\n",
	];
	const encoder = new TextEncoder();
	const stream = new ReadableStream({
		start(controller) {
			for (const event of events) controller.enqueue(encoder.encode(event));
			controller.close();
		},
	});
	const fetchImpl = async (_url: string, init: any) => {
		captured = JSON.parse(init.body);
		return { status: 200, text: async () => "", body: stream };
	};
	const client = createOpenRouterClient({
		apiKey: KEY,
		baseUrl: "https://openrouter.ai/api/v1",
		model: "any/model",
		requireZdr: true,
		fetchImpl,
	});
	const deltas: string[] = [];
	await client.streamResponse([{ role: "user", content: "x" }], {
		onDelta: (delta) => deltas.push(delta),
	});
	assert.equal(deltas.join(""), "ok");
	assert.deepEqual(captured.provider, { data_collection: "deny", zdr: true });
});

test("C1: streaming uses the SSE parser correctly across odd boundaries", () => {
	const parser = new SseParser();
	assert.deepEqual(parser.push('data: {"choices":[{"delta":{"content":"a"'), []);
	assert.deepEqual(
		parser.push('}}]}\n\ndata: {"choices":[{"delta":{"content":"b"}}]}\r\n\r\n'),
		['{"choices":[{"delta":{"content":"a"}}]}', '{"choices":[{"delta":{"content":"b"}}]}']
	);
	assert.deepEqual(parser.push("data: [DONE]\n\n"), ["[DONE]"]);
	assert.equal(parser.isDone, true);
	assert.equal(extractDelta('{"choices":[{"delta":{"content":"c"}}]}'), "c");
	assert.equal(extractDelta('{"choices":[{"delta":{}}]}'), "");
});

test("C1: non-stream parsing handles string and array content and refusals", () => {
	assert.equal(parseCompletion(jsonResponse("plain text")), "plain text");
	assert.equal(
		parseCompletion(jsonResponse([{ type: "text", text: "part one" }, { type: "text", text: " two" }])),
		"part one two"
	);
	assert.throws(
		() => parseCompletion(JSON.stringify({ choices: [{ message: { refusal: "no" } }] })),
		/Model refused: no/
	);
	assert.throws(() => parseCompletion("not json"), /Malformed response from OpenRouter/);
	assert.throws(() => parseCompletion(JSON.stringify({ choices: [] })), /no choices/);
	assert.throws(() => parseCompletion(JSON.stringify({ choices: [{}] })), /no text content/);
});

test("C1: 401/402/429/5xx errors are sanitized and never leak the key", () => {
	const cases: [number, string][] = [
		[401, "unauthorized"],
		[402, "insufficient credits"],
		[429, "rate limited"],
		[500, "upstream error"],
		[503, "upstream error"],
	];
	for (const [status, expected] of cases) {
		const error = sanitizeHttpError(
			status,
			JSON.stringify({ error: { message: `bad things with ${KEY}` } })
		);
		assert.equal(error.status, status);
		assert.match(error.message, new RegExp(expected));
		assert.doesNotMatch(error.message, /test-key-0123456789/);
	}
	assert.doesNotMatch(redactErrorMessage(`Bearer ${KEY} failed`), /test-key-0123456789/);
});

test("C1: streaming HTTP errors are rejected before any delta", async () => {
	const server = await withServer((_req, res) => {
		res.writeHead(429, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: `slow down ${KEY}` } }));
	});
	try {
		const client = createOpenRouterClient({
			apiKey: KEY,
			baseUrl: `${server.url}/v1`,
			model: "any/model",
		});
		const deltas: string[] = [];
		await assert.rejects(
			() => client.streamResponse([{ role: "user", content: "x" }], { onDelta: (d) => deltas.push(d) }),
			/OpenRouter 429: rate limited/
		);
		assert.deepEqual(deltas, []);
	} finally {
		await server.close();
	}
});

test("C1: malformed SSE events are reported, not silently swallowed", async () => {
	const server = await withServer((_req, res) => {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.end('data: {"choices":\n\n');
	});
	try {
		const client = createOpenRouterClient({
			apiKey: KEY,
			baseUrl: `${server.url}/v1`,
			model: "any/model",
		});
		await assert.rejects(
			() => client.streamResponse([{ role: "user", content: "x" }], { onDelta: () => {} }),
			/Malformed SSE event from OpenRouter/
		);
	} finally {
		await server.close();
	}
});

test("C1: ZDR is on by default, can be disabled, and never leaks to other gateways", () => {
	assert.deepEqual(providerPreferences(true, "https://openrouter.ai/api/v1"), {
		data_collection: "deny",
		zdr: true,
	});
	assert.equal(providerPreferences(false, "https://openrouter.ai/api/v1"), undefined);
	// Local gateway (Ollama) and other hosts never receive OpenRouter routing fields.
	assert.equal(providerPreferences(true, "http://127.0.0.1:11434/v1"), undefined);
	assert.equal(providerPreferences(true, "https://api.example.com/v1"), undefined);
	// Undefined base URL means the OpenRouter default, so ZDR still applies.
	assert.deepEqual(providerPreferences(true), { data_collection: "deny", zdr: true });

	assert.equal(isOpenRouterEndpoint("https://openrouter.ai/api/v1"), true);
	assert.equal(isOpenRouterEndpoint("https://api.example.com/v1"), false);

	const body = buildChatRequestBody({
		model: "m",
		messages: [{ role: "user", content: "x" }],
		stream: false,
		requireZdr: false,
		baseUrl: "https://openrouter.ai/api/v1",
	});
	assert.equal("provider" in body, false);
});

test("C1: base URL validation allows HTTPS and local HTTP only", () => {
	assert.equal(validateBaseUrl("https://openrouter.ai/api/v1"), "https://openrouter.ai/api/v1");
	assert.equal(validateBaseUrl("http://localhost:11434/v1"), "http://localhost:11434/v1");
	assert.equal(validateBaseUrl("http://127.0.0.1:11434"), "http://127.0.0.1:11434");
	assert.throws(() => validateBaseUrl("http://example.com/v1"), /HTTPS/);
	assert.throws(() => validateBaseUrl("not a url"), /Invalid base URL/);
	assert.equal(chatCompletionsUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1/chat/completions");
	assert.equal(chatCompletionsUrl(undefined), "https://openrouter.ai/api/v1/chat/completions");
});

test("C1: a missing key fails before any request is sent", async () => {
	let called = false;
	const client = createOpenRouterClient({
		apiKey: "  ",
		baseUrl: "https://openrouter.ai/api/v1",
		model: "m",
		requestUrl: async () => {
			called = true;
			return { status: 200, text: "{}" };
		},
	});
	await assert.rejects(
		() => client.getResponse([{ role: "user", content: "x" }]),
		/API key is not set/
	);
	assert.equal(called, false);
});
