// Pure canvas-context message assembly: explicit selected context only.
// Folder/vault access is gated elsewhere (privacy/guards.ts) and never happens
// here.

import type { ChatMessage, ChatRole } from "./openrouterClient.ts";
import { contextLimitForModel } from "./models.ts";
import { estimateTokens, truncateToTokens } from "./tokenizer.ts";

export interface CanvasContextNode {
	text: string;
	role?: ChatRole;
	edgeLabel?: string;
}

export interface BuildCanvasMessagesInput {
	nodes: CanvasContextNode[];
	systemPrompt?: string;
	prompt?: string;
	model: string;
	maxInputTokens?: number;
	maxDepth?: number;
}

export interface BuiltMessages {
	messages: ChatMessage[];
	tokenCount: number;
	truncated: boolean;
}

const SYSTEM_PROMPT_MARKER = "SYSTEM PROMPT";

export function isSystemPromptNode(text: string): boolean {
	return text.trim().startsWith(SYSTEM_PROMPT_MARKER);
}

export function extractSystemPromptFromNodes(
	nodes: CanvasContextNode[]
): string | undefined {
	for (const node of nodes) {
		if (isSystemPromptNode(node.text || "")) {
			return node.text
				.replace(SYSTEM_PROMPT_MARKER, "")
				.replace(/^[:\s]+/, "")
				.trim();
		}
	}
	return undefined;
}

/**
 * Build chat messages from explicitly collected canvas nodes, newest last.
 * Nodes that would exceed the model's input budget are truncated, not dropped,
 * and everything after the budget is skipped.
 */
export function buildCanvasMessages(
	input: BuildCanvasMessagesInput
): BuiltMessages {
	const empty: BuiltMessages = {
		messages: [],
		tokenCount: 0,
		truncated: false,
	};
	const allNodes = input.nodes || [];
	if (!allNodes.length && !input.prompt) return empty;

	const modelLimit = contextLimitForModel(input.model);
	const inputLimit =
		input.maxInputTokens && input.maxInputTokens > 0
			? Math.min(input.maxInputTokens, modelLimit)
			: modelLimit;

	const systemPrompt =
		input.systemPrompt || extractSystemPromptFromNodes(allNodes);
	const messages: ChatMessage[] = [];
	let tokens = 0;
	let truncated = false;

	if (systemPrompt) {
		const text = truncateToTokens(systemPrompt, inputLimit);
		messages.push({ role: "system", content: text });
		tokens += estimateTokens(text);
	}

	const depth = input.maxDepth ?? 0;
	const included = depth > 0 ? allNodes.slice(-depth) : allNodes;

	for (const node of included) {
		const text = (node.text || "").trim();
		if (!text) continue;
		// A "SYSTEM PROMPT" note is context, not a chat turn.
		if (isSystemPromptNode(text)) continue;

		const remaining = inputLimit - tokens;
		if (remaining <= 0) {
			truncated = true;
			break;
		}
		let content = text;
		if (estimateTokens(content) > remaining) {
			content = truncateToTokens(content, remaining - 1);
			truncated = true;
			if (node.edgeLabel) {
				messages.push({ role: "user", content: node.edgeLabel });
			}
			if (content) {
				messages.push({
					role: node.role === "assistant" ? "assistant" : "user",
					content,
				});
				tokens += estimateTokens(content);
			}
			break;
		}
		if (node.edgeLabel) {
			messages.push({ role: "user", content: node.edgeLabel });
			tokens += estimateTokens(node.edgeLabel);
		}
		messages.push({
			role: node.role === "assistant" ? "assistant" : "user",
			content,
		});
		tokens += estimateTokens(content);
	}

	if (input.prompt) {
		const remaining = inputLimit - tokens;
		if (remaining > 0) {
			const content = truncateToTokens(input.prompt, remaining);
			messages.push({ role: "user", content });
			tokens += estimateTokens(content);
		} else {
			truncated = true;
		}
	}

	return { messages, tokenCount: tokens, truncated };
}
