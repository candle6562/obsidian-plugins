// Settings defaults and load-time migration. Pure: no Obsidian import, so the
// privacy defaults and their migration are directly testable.

import { OPENROUTER_DEFAULT_BASE_URL, MODEL_PRESETS } from "../llm/models.ts";

export interface SystemPrompt {
	id: number;
	act: string;
	prompt: string;
}

export type MarginCriticMode =
	| "disagree-only"
	| "disagree-or-deepen"
	| "always-comment";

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
	/** Show top-right status/role pill badges on Canvas cards. */
	showCardBadges: boolean;
	/** Show always-visible action buttons at the bottom of Socratic / Critic cards. */
	showCardActionButtons: boolean;
	/** Show a compact "? Guide" help button in the top-right corner of the Canvas. */
	showCanvasHelpButton: boolean;
	/** Color-code Socratic subskill branches 0-5 as a zoom-out mastery heatmap. */
	socraticMasteryHeatmap: boolean;
	/** Auto-fork red Misconception side-nodes when errors are spotted. */
	socraticMisconceptionNodes: boolean;
	/** Enable non-Socratic "Rabbit Hole" tangent forks from Socratic cards. */
	socraticTangentFork: boolean;
	/** Enable converging Boss Node Final Assessment once subskills hit target mastery. */
	socraticBossNode: boolean;
	/** Enable 1-click Distill Branch -> Permanent Obsidian Markdown note. */
	socraticDistillToNote: boolean;
	/** Default Socratic mastery target (4 = independent, 5 = full mastery). */
	socraticDefaultTargetLevel: 4 | 5;
	/** Number of questions in Socratic Lite quick comprehension checks (3-5). */
	socraticLiteQuestionCount: number;
	/** Default instruction sent by Ask / Refine AI when the comment box is left blank. */
	askAiDefaultPrompt: string;
	/** Auto-run the default prompt immediately when opening Ask / Refine AI. */
	askRefineAutoRun: boolean;
	/** Skip the separate preview popup inside Ask/Refine & Socratic Lite modals. */
	skipPreviewForInteractiveModals: boolean;
	/** Vault folder for distilled permanent notes. */
	distillFolder: string;
	/** Opt-in: enable Live Margin Critic on new/edited cards by default. */
	marginCriticEnabled: boolean;
	/** When Margin Critic intervenes: disagreements only, disagree/deepen, or always. */
	marginCriticMode: MarginCriticMode;
	/** Debounce delay (ms) after editing/blur before Margin Critic runs. */
	marginCriticDebounceMs: number;
	/** Minimum card text length (chars) before Margin Critic evaluates it. */
	marginCriticMinChars: number;
	/** Optional fast/cheap model override for Margin Critic (blank = main model). */
	marginCriticModel: string;
	/** Show a subtle green "Checked · Silent" badge when Margin Critic approves a card. */
	marginCriticSilentBadge: boolean;
	/** Opt-in: allow Live Margin Critic to send without opening the preview modal each time. */
	marginCriticSkipPreview: boolean;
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

export const DEFAULT_ASK_AI_PROMPT =
	"Critique this note concisely — point out any flaws, gaps, or sharper ways to frame it. Keep the response succinct.";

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
	showCardBadges: true,
	showCardActionButtons: true,
	showCanvasHelpButton: true,
	socraticMasteryHeatmap: true,
	socraticMisconceptionNodes: true,
	socraticTangentFork: true,
	socraticBossNode: true,
	socraticDistillToNote: true,
	socraticDefaultTargetLevel: 4,
	socraticLiteQuestionCount: 4,
	askAiDefaultPrompt: DEFAULT_ASK_AI_PROMPT,
	askRefineAutoRun: false,
	skipPreviewForInteractiveModals: true,
	distillFolder: "Socratic Notes",
	// Live Margin Critic defaults: strictly opt-in and preview-gated.
	marginCriticEnabled: false,
	marginCriticMode: "disagree-or-deepen",
	marginCriticDebounceMs: 2500,
	marginCriticMinChars: 25,
	marginCriticModel: "",
	marginCriticSilentBadge: true,
	marginCriticSkipPreview: false,
};

const BOOLEAN_DEFAULTS = {
	previewContext: true,
	requireZdr: true,
	allowFolderProcessing: false,
	allowVaultWideContext: false,
	debugLogging: false,
	showCardBadges: true,
	showCardActionButtons: true,
	showCanvasHelpButton: true,
	socraticMasteryHeatmap: true,
	socraticMisconceptionNodes: true,
	socraticTangentFork: true,
	socraticBossNode: true,
	socraticDistillToNote: true,
	marginCriticEnabled: false,
	marginCriticSilentBadge: true,
	marginCriticSkipPreview: false,
	askRefineAutoRun: false,
	skipPreviewForInteractiveModals: true,
} as const;

const VALID_CRITIC_MODES = new Set<MarginCriticMode>([
	"disagree-only",
	"disagree-or-deepen",
	"always-comment",
]);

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
		"marginCriticDebounceMs",
		"marginCriticMinChars",
	] as const) {
		const value = (merged as any)[key];
		if (typeof value !== "number" || Number.isNaN(value)) {
			(merged as any)[key] = DEFAULT_SETTINGS[key];
		}
	}
	merged.marginCriticDebounceMs = Math.max(
		500,
		Math.min(30000, Math.round(merged.marginCriticDebounceMs))
	);
	merged.marginCriticMinChars = Math.max(
		5,
		Math.min(2000, Math.round(merged.marginCriticMinChars))
	);
	merged.socraticDefaultTargetLevel =
		Number(data.socraticDefaultTargetLevel) === 5 ? 5 : 4;
	const liteCount = Number(data.socraticLiteQuestionCount);
	merged.socraticLiteQuestionCount = Number.isFinite(liteCount)
		? Math.max(3, Math.min(5, Math.round(liteCount)))
		: DEFAULT_SETTINGS.socraticLiteQuestionCount;
	if (typeof data.askAiDefaultPrompt !== "string" || !data.askAiDefaultPrompt.trim()) {
		merged.askAiDefaultPrompt = DEFAULT_ASK_AI_PROMPT;
	}
	merged.marginCriticMode = VALID_CRITIC_MODES.has(
		data.marginCriticMode as MarginCriticMode
	)
		? (data.marginCriticMode as MarginCriticMode)
		: DEFAULT_SETTINGS.marginCriticMode;
	if (typeof data.marginCriticModel !== "string") {
		merged.marginCriticModel = "";
	}
	if (typeof data.distillFolder !== "string") {
		merged.distillFolder = DEFAULT_SETTINGS.distillFolder;
	}
	if (!Array.isArray(merged.systemPrompts)) merged.systemPrompts = [];
	if (!Array.isArray(merged.userSystemPrompts)) merged.userSystemPrompts = [];
	return merged;
}
