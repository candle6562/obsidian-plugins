// Settings defaults and load-time migration. Pure: no Obsidian import, so the
// privacy defaults and their migration are directly testable.

import { OPENROUTER_DEFAULT_BASE_URL, MODEL_PRESETS } from "../llm/models.ts";

export interface SystemPrompt {
	id: number;
	act: string;
	prompt: string;
}

export interface AugmentedCanvasSettings {
	/** OpenRouter API key, stored locally in this plugin's data.json (plain text). */
	apiKey: string;
	/** OpenAI-compatible base URL; defaults to OpenRouter, may point at a local gateway. */
	baseUrl: string;
	/** Free-text model id, e.g. `openrouter/auto`. */
	apiModel: string;
	temperature: number;
	systemPrompt: string;
	/** Preview the exact outgoing payload before every send. */
	previewContext: boolean;
	/** Ask OpenRouter for zero data retention and deny prompt collection. */
	requireZdr: boolean;
	/** Opt-in: send a whole folder to the model. */
	allowFolderProcessing: boolean;
	/** Opt-in: read vault-wide / recent-file context. */
	allowVaultWideContext: boolean;
	/** Verbose console logging (redacted, never notes or keys in full). */
	debugLogging: boolean;
	maxInputTokens: number;
	maxResponseTokens: number;
	maxDepth: number;
	systemPrompts: SystemPrompt[];
	userSystemPrompts: SystemPrompt[];
	flashcardsSystemPrompt: string;
	insertRelevantQuestionsFilesCount: number;
	relevantQuestionsSystemPrompt: string;
	[key: string]: unknown;
}

const DEFAULT_SYSTEM_PROMPT = `
You must respond in markdown.
The response must be in the same language the user used, default to english.
`.trim();

const FLASHCARDS_SYSTEM_PROMPT = `
You will create a file containing flashcards.

The front of the flashcard must be a question.

The question must not give the answer, If the question is too precise, ask a more general question.

If there is a list in the text given by the user. Start by creating a flashcard asking about this list.

The filename, can be written with spaces, must not contain the word "flashcard", must tell the subjects of the flashcards.
`.trim();

const RELEVANT_QUESTION_SYSTEM_PROMPT = `
You will ask relevant questions based on the user input.

These questions must be opened questions.

Priories questions that connect different topics together.
`.trim();

export const DEFAULT_SETTINGS: AugmentedCanvasSettings = {
	apiKey: "",
	baseUrl: OPENROUTER_DEFAULT_BASE_URL,
	apiModel: MODEL_PRESETS[0].id,
	temperature: 1,
	systemPrompt: DEFAULT_SYSTEM_PROMPT,
	// Privacy defaults: preview on, ZDR on, broad context off, debug off.
	previewContext: true,
	requireZdr: true,
	allowFolderProcessing: false,
	allowVaultWideContext: false,
	debugLogging: false,
	maxInputTokens: 0,
	maxResponseTokens: 0,
	maxDepth: 0,
	systemPrompts: [],
	userSystemPrompts: [],
	flashcardsSystemPrompt: FLASHCARDS_SYSTEM_PROMPT,
	insertRelevantQuestionsFilesCount: 10,
	relevantQuestionsSystemPrompt: RELEVANT_QUESTION_SYSTEM_PROMPT,
};

const BOOLEAN_DEFAULTS = {
	previewContext: true,
	requireZdr: true,
	allowFolderProcessing: false,
	allowVaultWideContext: false,
	debugLogging: false,
} as const;

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

/**
 * Merge persisted data with defaults. Privacy flags are only honoured when they
 * are real booleans: a stored string (or missing value) falls back to the
 * privacy-preserving default instead of silently disabling a guard.
 */
export function resolveSettings(
	persisted: Partial<AugmentedCanvasSettings> | null | undefined
): AugmentedCanvasSettings {
	const data = persisted || {};
	const merged: AugmentedCanvasSettings = {
		...DEFAULT_SETTINGS,
		...data,
	} as AugmentedCanvasSettings;
	for (const key of Object.keys(BOOLEAN_DEFAULTS) as (keyof typeof BOOLEAN_DEFAULTS)[]) {
		(merged as any)[key] = bool((data as any)[key], BOOLEAN_DEFAULTS[key]);
	}
	if (typeof data.apiKey !== "string") merged.apiKey = "";
	if (typeof data.baseUrl !== "string" || !data.baseUrl.trim()) {
		merged.baseUrl = OPENROUTER_DEFAULT_BASE_URL;
	}
	if (typeof data.apiModel !== "string" || !data.apiModel.trim()) {
		merged.apiModel = MODEL_PRESETS[0].id;
	}
	for (const key of [
		"maxInputTokens",
		"maxResponseTokens",
		"maxDepth",
		"temperature",
		"insertRelevantQuestionsFilesCount",
	] as const) {
		const value = (merged as any)[key];
		if (typeof value !== "number" || Number.isNaN(value)) {
			(merged as any)[key] = DEFAULT_SETTINGS[key];
		}
	}
	if (!Array.isArray(merged.systemPrompts)) merged.systemPrompts = [];
	if (!Array.isArray(merged.userSystemPrompts)) merged.userSystemPrompts = [];
	return merged;
}
