// The one place plugin actions talk to the model. Every send path previews the
// exact payload first (unless the user turned previewContext off), redacts
// what it logs, and never touches the network on cancel.

import { App, Notice, requestUrl } from "obsidian";
import type { AugmentedCanvasSettings } from "../settings/AugmentedCanvasSettings.ts";
import { buildPreview, PreviewGate } from "../privacy/preview.ts";
import {
	createOpenRouterClient,
	type ChatMessage,
	type RequestUrlLike,
} from "./openrouterClient.ts";
import { redactLogPayload } from "../privacy/redact.ts";
import { confirmPreview, notifyError } from "../modals/PreviewModal.ts";
import { logDebug } from "../logDebug.ts";

export const obsidianRequestUrl: RequestUrlLike = async (request) => {
	const response = await requestUrl({
		url: request.url,
		method: request.method,
		headers: request.headers,
		body: request.body,
		throw: false,
	});
	return { status: response.status, text: response.text };
};

export function clientFor(settings: AugmentedCanvasSettings) {
	return createOpenRouterClient({
		apiKey: settings.apiKey,
		baseUrl: settings.baseUrl,
		model: settings.apiModel,
		requireZdr: settings.requireZdr,
		maxResponseTokens: settings.maxResponseTokens,
		maxInputTokens: settings.maxInputTokens,
		temperature: settings.temperature,
		requestUrl: obsidianRequestUrl,
	});
}

function missingKey(): never {
	new Notice("Set your OpenRouter API key in the plugin settings first");
	throw new Error("Missing OpenRouter API key");
}

/** Shows the preview, then runs `run` only if the user chose Send. */
export async function sendWithPreview(
	app: App,
	settings: AugmentedCanvasSettings,
	messages: ChatMessage[],
	run: () => Promise<void>
): Promise<boolean> {
	const preview = buildPreview(messages, settings.apiModel);
	logDebug(
		"Outgoing request preview",
		redactLogPayload(preview.messages, preview.model, [settings.apiKey])
	);
	if (!settings.previewContext) {
		await run();
		return true;
	}
	const gate = new PreviewGate((shown) => confirmPreview(app, shown));
	const outcome = await gate.send(messages, settings.apiModel, run);
	return outcome.sent;
}

/** Non-streaming send; returns the free-text content (or parsed JSON). */
export async function sendNonStreaming(
	app: App,
	settings: AugmentedCanvasSettings,
	messages: ChatMessage[],
	options: { isJSON?: boolean; skipPreview?: boolean } = {}
): Promise<{ text: string; json?: any }> {
	if (!settings.apiKey?.trim()) missingKey();
	const client = clientFor(settings);
	let response: { text: string; json?: any } | undefined;
	const effectiveSettings = options.skipPreview
		? { ...settings, previewContext: false }
		: settings;
	const sent = await sendWithPreview(
		app,
		effectiveSettings,
		messages,
		async () => {
			const result = await client.getResponse(messages, options);
			response = { text: result.text, json: result.json };
		}
	);
	if (!sent || !response) throw new Error("Send cancelled");
	return response;
}

/** Streaming send; returns false when the user cancelled (no deltas sent). */
export async function streamResponse(
	app: App,
	settings: AugmentedCanvasSettings,
	messages: ChatMessage[],
	onDelta: (delta: string) => void,
	options: { skipPreview?: boolean } = {}
): Promise<boolean> {
	if (!settings.apiKey?.trim()) missingKey();
	const client = clientFor(settings);
	const effectiveSettings = options.skipPreview
		? { ...settings, previewContext: false }
		: settings;
	return sendWithPreview(app, effectiveSettings, messages, async () => {
		await client.streamResponse(messages, { onDelta });
	});
}

export { notifyError, buildPreview };
