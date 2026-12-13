// Native, dependency-free token estimation and context budgeting.
//
// This replaces js-tiktoken: it is deliberately conservative (it over-counts
// rather than under-counts) and makes no network call, so it works offline and
// adds no runtime dependency.

export const DEFAULT_CONTEXT_LIMIT = 128000;

/** A single conservative token estimate: ~4 characters per token, at least 1. */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	// Long strings of letters/digits average ~4 chars per token; punctuation and
	// whitespace tokenize denser, so add one token per 16 non-alphanumeric chars.
	const dense = (text.match(/[^a-zA-Z0-9\s]/g) || []).length;
	return Math.ceil(text.length / 4) + Math.ceil(dense / 16);
}

export function estimateMessagesTokens(
	messages: { content: string }[]
): number {
	// 4 tokens of per-message framing, like the chat format overhead.
	return messages.reduce(
		(total, message) => total + estimateTokens(message.content) + 4,
		0
	);
}

/** Native substring truncation to a token budget (never splits a surrogate pair). */
export function truncateToTokens(text: string, maxTokens: number): string {
	if (maxTokens <= 0) return "";
	if (estimateTokens(text) <= maxTokens) return text;
	const maxChars = Math.max(0, maxTokens * 4);
	let cut = text.slice(0, maxChars);
	// Do not leave a lone high surrogate at the end.
	if (cut.length && /[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
	return cut;
}

export interface ContextBudget {
	limit: number;
	maxInputTokens: number;
	used: number;
	remaining: number;
}

export function contextBudget(
	modelLimit: number,
	maxInputTokens: number,
	used = 0
): ContextBudget {
	const limit =
		maxInputTokens > 0 ? Math.min(maxInputTokens, modelLimit) : modelLimit;
	return {
		limit,
		maxInputTokens,
		used,
		remaining: Math.max(0, limit - used),
	};
}
