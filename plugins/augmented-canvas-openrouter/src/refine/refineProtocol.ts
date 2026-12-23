// Pure unified "Ask / Refine AI" prompt builder and output cleaner.
// Handles both:
//   - "ask"    (critique, question, deepen, summarize, counterexample)
//   - "refine" (in-place rewrite preserving intent & clean Markdown)
// And supports multi-round follow-ups while preserving manual user edits.
// Zero Obsidian imports — 100% unit-testable.

import type { ChatMessage } from "../llm/openrouterClient.ts";

export type AskRefineMode = "ask" | "refine";

export interface RefineRound {
	round: number;
	instruction: string;
	draft: string;
}

const REFINE_SYSTEM_PROMPT = `
You refine Obsidian Canvas note cards for clarity, technical accuracy, and conciseness.

RULES:
- Preserve the user's core intent, facts, and structure unless correcting a clear factual flaw or ambiguity.
- Tighten prose, sharpen phrasing, and use clean Markdown (headings/bullets only where helpful).
- Respond ONLY with the refined card Markdown text — NO preamble ("Here is your refined note:"), NO sign-off, NO outer code fence wrapping the whole note.
- Match the language the user used (default English).
`.trim();

const ASK_SYSTEM_PROMPT = `
You respond to a user's comment or critique request on an Obsidian Canvas note card.

RULES:
- Be direct, sharp, and succinct — respond in clean Markdown with no filler or flattery.
- Keep your answer focused and scannable so it reads cleanly as a Canvas card.
- Match the language the user used (default English).
`.trim();

export function buildAskRefineInitialMessages(input: {
	originalText: string;
	mode: AskRefineMode;
	instruction: string;
	parentContext?: string;
}): ChatMessage[] {
	if (input.mode === "refine") {
		const contextBlock = input.parentContext?.trim()
			? `Nearby connected context (background only — do NOT merge into the card):\n"""\n${input.parentContext.trim().slice(0, 1200)}\n"""\n\n`
			: "";
		const extra = input.instruction.trim()
			? `\n\nSpecific refinement focus: ${input.instruction.trim()}`
			: "";
		return [
			{ role: "system", content: REFINE_SYSTEM_PROMPT },
			{
				role: "user",
				content: `${contextBlock}Refine this Canvas card for clarity, precision, and conciseness:${extra}\n\n"""\n${input.originalText.trim()}\n"""`,
			},
		];
	}

	const contextBlock = input.parentContext?.trim()
		? `Ancestor / connected context:\n"""\n${input.parentContext.trim().slice(0, 1600)}\n"""\n\n`
		: "";
	return [
		{ role: "system", content: ASK_SYSTEM_PROMPT },
		{
			role: "user",
			content: `${contextBlock}Canvas card:\n"""\n${input.originalText.trim()}\n"""\n\nInstruction:\n${input.instruction.trim()}`,
		},
	];
}

export function buildAskRefineFollowUpMessages(input: {
	originalText: string;
	currentDraft: string;
	mode: AskRefineMode;
	followUpInstruction: string;
	previousInstructions?: string[];
}): ChatMessage[] {
	const historyNote =
		input.previousInstructions && input.previousInstructions.length > 0
			? `Earlier rounds: ${input.previousInstructions.slice(-4).join(" -> ")}\n\n`
			: "";

	const system =
		input.mode === "refine" ? REFINE_SYSTEM_PROMPT : ASK_SYSTEM_PROMPT;

	return [
		{ role: "system", content: system },
		{
			role: "user",
			content: [
				`Original card:\n"""\n${input.originalText.trim().slice(0, 3000)}\n"""`,
				`Current editable draft (keep any manual edits the user made unless their instruction changes them):\n"""\n${input.currentDraft.trim()}\n"""`,
				`${historyNote}User's follow-up instruction / question:\n${input.followUpInstruction.trim()}`,
				"Return ONLY the updated Markdown text (no preamble or outer code fence).",
			].join("\n\n"),
		},
	];
}

// Backwards-compatible aliases used by existing tests/callers.
export function buildInitialRefineMessages(
	originalText: string,
	parentContext?: string
): ChatMessage[] {
	return buildAskRefineInitialMessages({
		originalText,
		mode: "refine",
		instruction: "",
		parentContext,
	});
}

export function buildFollowUpRefineMessages(input: {
	originalText: string;
	currentDraft: string;
	followUpInstruction: string;
	previousInstructions?: string[];
}): ChatMessage[] {
	return buildAskRefineFollowUpMessages({
		...input,
		mode: "refine",
	});
}

/**
 * Strip accidental outer ```markdown ... ``` wrappers if a model adds them.
 */
export function cleanRefinedOutput(raw: string): string {
	const trimmed = String(raw || "").trim();
	const fenced = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
	if (fenced) return fenced[1].trim();
	return trimmed;
}
