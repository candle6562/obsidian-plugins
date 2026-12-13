// Free-text model support: OpenRouter accepts any model id, so this is a
// preset list plus a context-limit lookup with a safe default. No closed enum,
// no validation against a hard-coded OpenAI model set.

import { DEFAULT_CONTEXT_LIMIT } from "./tokenizer.ts";

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export interface ModelPreset {
	id: string;
	name: string;
	contextLimit: number;
}

export const MODEL_PRESETS: ModelPreset[] = [
	{
		id: "openrouter/auto",
		name: "OpenRouter Auto",
		contextLimit: DEFAULT_CONTEXT_LIMIT,
	},
	{
		id: "openai/gpt-4o-mini",
		name: "OpenAI GPT-4o mini",
		contextLimit: 128000,
	},
	{
		id: "openai/gpt-4o",
		name: "OpenAI GPT-4o",
		contextLimit: 128000,
	},
	{
		id: "anthropic/claude-3.5-sonnet",
		name: "Anthropic Claude 3.5 Sonnet",
		contextLimit: 200000,
	},
	{
		id: "google/gemini-2.0-flash-001",
		name: "Google Gemini 2.0 Flash",
		contextLimit: 1048576,
	},
	{
		id: "meta-llama/llama-3.1-70b-instruct",
		name: "Meta Llama 3.1 70B Instruct",
		contextLimit: 131072,
	},
	{
		id: "mistralai/mistral-large",
		name: "Mistral Large",
		contextLimit: 128000,
	},
];

const CONTEXT_LIMITS: Record<string, number> = MODEL_PRESETS.reduce(
	(limits, preset) => {
		limits[preset.id] = preset.contextLimit;
		return limits;
	},
	{} as Record<string, number>
);

/** Look up a context limit by model id; unknown free-text ids get the safe default. */
export function contextLimitForModel(model: string | undefined): number {
	if (!model) return DEFAULT_CONTEXT_LIMIT;
	return CONTEXT_LIMITS[model.trim()] ?? DEFAULT_CONTEXT_LIMIT;
}

export function isKnownPreset(model: string | undefined): boolean {
	return !!model && model.trim() in CONTEXT_LIMITS;
}
