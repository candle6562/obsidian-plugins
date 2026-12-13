// Native prompt search: replaces fuse.js with substring + token matching.
// Deterministic, dependency-free, and good enough for a prompt picker.

export interface SearchablePrompt {
	act: string;
	prompt: string;
}

export function tokenizeQuery(query: string): string[] {
	return query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
}

function score(prompt: SearchablePrompt, query: string, tokens: string[]): number {
	const act = prompt.act.toLowerCase();
	const body = prompt.prompt.toLowerCase();
	let total = 0;
	if (act === query) total += 100;
	if (act.startsWith(query)) total += 50;
	const actIndex = act.indexOf(query);
	if (actIndex !== -1) total += 20 - Math.min(actIndex, 19);
	if (body.includes(query)) total += 10;
	for (const token of tokens) {
		if (act.includes(token)) total += 6;
		if (body.includes(token)) total += 2;
	}
	return total;
}

/** Every query token must appear somewhere (AND semantics), best match first. */
export function searchPrompts<T extends { act: string; prompt: string }>(
	prompts: T[],
	query: string
): T[] {
	const normalized = query.trim().toLowerCase();
	if (!normalized) {
		return [...prompts].sort((a, b) => a.act.localeCompare(b.act));
	}
	const tokens = tokenizeQuery(normalized);
	return prompts
		.map((prompt) => ({ prompt, value: score(prompt, normalized, tokens) }))
		.filter(({ prompt, value }) => {
			if (value <= 0) return false;
			const haystack = `${prompt.act.toLowerCase()} ${prompt.prompt.toLowerCase()}`;
			return tokens.every((token) => haystack.includes(token));
		})
		.sort((a, b) => b.value - a.value || a.prompt.act.localeCompare(b.prompt.act))
		.map(({ prompt }) => prompt);
}
