// Pure Live Margin Critic classifier, prompt builder, content hasher, and
// response parser. Zero Obsidian imports — 100% unit-testable.

import type { ChatMessage } from "../llm/openrouterClient.ts";
import type { MarginCriticMode } from "../settings/defaults.ts";
import { isSocraticHubText } from "../socratic/state.ts";

export interface MarginCriticDecision {
	intervene: boolean;
	kind?: "disagreement" | "deepen";
	edgeLabel?: string;
	headline?: string;
	commentary?: string;
}

export interface CardCriticEligibilityInput {
	text: string;
	meta?: Record<string, any>;
	minChars: number;
	lastEvaluatedHash?: string;
	dismissedHash?: string;
	forceManual?: boolean;
}

/**
 * Fast deterministic FNV-1a 32-bit hex hash of normalized card text.
 * Used to skip re-evaluating unchanged cards and remember dismissed critiques.
 */
export function hashCardContent(text: string): string {
	const normalized = String(text || "").trim().replace(/\s+/g, " ");
	let hash = 0x811c9dc5;
	for (let i = 0; i < normalized.length; i++) {
		hash ^= normalized.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

export function shouldEvaluateCardForCritic(
	input: CardCriticEligibilityInput
): { eligible: boolean; reason?: string; hash: string } {
	const text = String(input.text || "").trim();
	const hash = hashCardContent(text);
	const meta = input.meta || {};

	if (!text) return { eligible: false, reason: "empty", hash };
	if (!input.forceManual && text.length < Math.max(5, input.minChars)) {
		return { eligible: false, reason: "too-short", hash };
	}
	if (isSocraticHubText(text)) {
		return { eligible: false, reason: "socratic-hub", hash };
	}
	if (!input.forceManual) {
		if (meta.chat_role === "assistant") {
			return { eligible: false, reason: "assistant-card", hash };
		}
		if (meta.ac_critic_role || meta.ac_tangent_role) {
			return { eligible: false, reason: "plugin-card", hash };
		}
		if (meta.socratic_role) {
			return { eligible: false, reason: "socratic-managed", hash };
		}
		if (input.lastEvaluatedHash && input.lastEvaluatedHash === hash) {
			return { eligible: false, reason: "unchanged", hash };
		}
		if (input.dismissedHash && input.dismissedHash === hash) {
			return { eligible: false, reason: "dismissed", hash };
		}
	}

	return { eligible: true, hash };
}

export function buildMarginCriticMessages(
	cardText: string,
	mode: MarginCriticMode,
	connectedContext?: string
): ChatMessage[] {
	const modeGuidance =
		mode === "disagree-only"
			? `STRICT MODE (disagree-only):
- Set "intervene": true ONLY if the note contains a factual error, logical contradiction, broken invariant, or misleading oversimplification.
- If the note is accurate (even if brief), you MUST return {"intervene": false}. Never nitpick style or praise the user.`
			: mode === "always-comment"
				? `ALWAYS-COMMENT MODE:
- Set "intervene": true and give either a sharp disagreement (if flawed) or a concise high-value edge case / next-level question ("kind": "deepen"). Keep it tight and non-sycophantic.`
				: `BALANCED MODE (disagree-or-deepen):
- Set "intervene": true ONLY when you spot either:
  (a) a concrete factual error, misconception, or false generalization ("kind": "disagreement"), OR
  (b) a genuinely important edge case, counterexample, or subtle next-level nuance the user is missing ("kind": "deepen").
- If the note is already accurate and solid, you MUST return {"intervene": false}. Stay silent rather than producing filler or praise.`;

	const system = `
You are a sharp, quiet Margin Critic watching an Obsidian Canvas study board.
You read one newly written user note and decide whether to stay silent or attach a brief margin note beside it.

${modeGuidance}

RULES:
- Never flatter ("Great note!"). Be direct, concise, and intellectually honest.
- Keep "commentary" to 2-4 crisp sentences max (or 1 concrete counterexample + 1 probing question).
- Return STRICT JSON ONLY matching this exact schema:
{
  "intervene": false
}
OR when intervening:
{
  "intervene": true,
  "kind": "disagreement" | "deepen",
  "edgeLabel": "2-4 word arrow label, e.g. 'Disagrees · Fig 8' or 'More to learn'",
  "headline": "Short 3-7 word margin card title",
  "commentary": "Concise explanation of the flaw or high-value edge case."
}
`.trim();

	const user = [
		connectedContext?.trim()
			? `Nearby connected context:\n"""\n${connectedContext.trim().slice(0, 1200)}\n"""`
			: "",
		`User's note card:\n"""\n${cardText.trim().slice(0, 4000)}\n"""`,
		"Evaluate and return strict JSON.",
	]
		.filter(Boolean)
		.join("\n\n");

	return [
		{ role: "system", content: system },
		{ role: "user", content: user },
	];
}

export function buildCriticExplainMessages(
	originalNote: string,
	criticCommentary: string
): ChatMessage[] {
	return [
		{
			role: "system",
			content:
				"Give a crisp, concrete explanation with a step-by-step counterexample or trace (4-10 lines of Markdown) clarifying the margin critique. Be direct and technical.",
		},
		{
			role: "user",
			content: [
				`Original note:\n"""\n${originalNote.trim().slice(0, 2000)}\n"""`,
				`Margin critique:\n"""\n${criticCommentary.trim().slice(0, 2000)}\n"""`,
				"Explain why in detail with a concrete counterexample or trace.",
			].join("\n\n"),
		},
	];
}

/**
 * Parse the Margin Critic JSON response. Fail-silent: malformed responses
 * return `{ intervene: false }` so the critic never spams broken cards.
 */
export function parseMarginCriticResponse(
	rawText: string,
	parsedJson?: unknown
): MarginCriticDecision {
	const candidate =
		parsedJson && typeof parsedJson === "object"
			? (parsedJson as Record<string, unknown>)
			: extractJson(rawText);

	if (!candidate || candidate.intervene !== true) {
		return { intervene: false };
	}

	const commentary =
		typeof candidate.commentary === "string" ? candidate.commentary.trim() : "";
	if (!commentary) return { intervene: false };

	const kind: "disagreement" | "deepen" =
		candidate.kind === "disagreement" ? "disagreement" : "deepen";

	const headline =
		typeof candidate.headline === "string" && candidate.headline.trim()
			? candidate.headline.trim().slice(0, 80)
			: kind === "disagreement"
				? "Wait — Are You Sure?"
				: "Subtle Edge Case Worth Exploring";

	const edgeLabel =
		typeof candidate.edgeLabel === "string" && candidate.edgeLabel.trim()
			? candidate.edgeLabel.trim().slice(0, 36)
			: kind === "disagreement"
				? "Disagrees"
				: "More to learn";

	return {
		intervene: true,
		kind,
		edgeLabel,
		headline,
		commentary,
	};
}

function extractJson(raw: string): Record<string, unknown> | null {
	const text = String(raw || "").trim();
	if (!text) return null;
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const body = fenced ? fenced[1].trim() : text;
	const start = body.indexOf("{");
	const end = body.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		const parsed = JSON.parse(body.slice(start, end + 1));
		return parsed && typeof parsed === "object"
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}
