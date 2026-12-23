// Pure iterative "Refine with AI" prompt builder and output cleaner.
// Zero Obsidian imports — 100% unit-testable.

import type { ChatMessage } from "../llm/openrouterClient.ts";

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

/**
 * Round 1: refine the card directly with no extra prompt popup needed.
 */
export function buildInitialRefineMessages(
	originalText: string,
	parentContext?: string
): ChatMessage[] {
	const contextBlock = parentContext?.trim()
		? `Nearby connected context (for background only — do NOT merge this into the card):\n"""\n${parentContext.trim().slice(0, 1200)}\n"""\n\n`
		: "";

	return [
		{ role: "system", content: REFINE_SYSTEM_PROMPT },
		{
			role: "user",
			content: `${contextBlock}Refine this Canvas card for clarity, precision, and conciseness:\n\n"""\n${originalText.trim()}\n"""`,
		},
	];
}

/**
 * Follow-up round: uses the user's CURRENT editable draft (preserving manual
 * edits made in the textarea!) plus their follow-up instruction or question.
 */
export function buildFollowUpRefineMessages(input: {
	originalText: string;
	currentDraft: string;
	followUpInstruction: string;
	previousInstructions?: string[];
}): ChatMessage[] {
	const historyNote =
		input.previousInstructions && input.previousInstructions.length > 0
			? `Earlier refinement notes: ${input.previousInstructions.slice(-4).join(" -> ")}\n\n`
			: "";

	return [
		{ role: "system", content: REFINE_SYSTEM_PROMPT },
		{
			role: "user",
			content: [
				`Original card:\n"""\n${input.originalText.trim().slice(0, 3000)}\n"""`,
				`Current editable draft (keep any manual edits the user made unless their instruction changes them):\n"""\n${input.currentDraft.trim()}\n"""`,
				`${historyNote}User's follow-up instruction / question:\n${input.followUpInstruction.trim()}`,
				"Return ONLY the updated refined card Markdown (no preamble or outer code fence).",
			].join("\n\n"),
		},
	];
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
