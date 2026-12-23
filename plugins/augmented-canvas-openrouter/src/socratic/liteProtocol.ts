// Pure "Socratic Lite" condensed single-topic comprehension check (3-5 questions).
// Runs in a clean popup modal with zero board clutter until the user chooses:
//   - Update Original Card (with editable refined note)
//   - Attach Summary Card (1 compact card)
//   - Attach Full Q&A Card (1 card with transcript + verdict)
//   - Close (leave board untouched)

import type { ChatMessage } from "../llm/openrouterClient.ts";
import type { CardBadge } from "../canvas/cardBadges.ts";

export type LiteVerdictStatus = "solid" | "partial" | "needs-review";
export type LiteActionKind =
	| "answer"
	| "just-tell-me"
	| "harder"
	| "easier"
	| "wrap-up";

export interface LiteTurnRecord {
	role: "tutor" | "user";
	text: string;
	tag?: string;
}

export interface SocraticLiteVerdict {
	status: LiteVerdictStatus;
	headline: string;
	nailed: string[];
	gaps: string[];
	takeaway: string;
	suggestedUpdatedNote: string;
}

export interface SocraticLiteState {
	topic: string;
	originalCardText: string;
	maxQuestions: number; // 3-5
	questionsAsked: number;
	difficulty: "easier" | "normal" | "harder";
	turns: LiteTurnRecord[];
	completed: boolean;
	verdict?: SocraticLiteVerdict;
}

export interface SocraticLiteTurnResponse {
	done: boolean;
	feedback?: string;
	question?: string;
	tag?: string;
	verdict?: SocraticLiteVerdict;
}

const SOCRATIC_LITE_SYSTEM_PROMPT = `
You run "Socratic Lite" — a tight, high-signal comprehension check (3 to 5 questions total) strictly scoped to ONE Obsidian Canvas card's content.

CRITICAL DIFFERENCE FROM FULL SOCRATIC TUTOR:
- Do NOT split the topic into a 7-subskill syllabus or broad curriculum.
- Stay laser-focused on verifying that the user genuinely understands the specific concept(s) in THIS card.
- Ask ONE sharp, concise question at a time. Never lecture, never flatter.
- Arc across the 3-5 questions:
  Q1: Core mechanism / explain WHY or predict an outcome in their own words (not parroting the card).
  Q2: Concrete practical scenario applying the card's idea.
  Q3: Subtle edge case, failure mode, or devil's advocate twist directly tied to the card.
  Q4-Q5 (if maxQuestions >= 4 or an earlier answer was shaky): probe the weakest spot or connect the pieces.
- When the user is wrong or vague, briefly note the flaw (1 sentence) and either probe tighter or move on cleanly — keep momentum brisk!
- Once questionsAsked reaches maxQuestions (or the user asks to wrap up), set "done": true and emit a crisp "verdict" PLUS a clean, improved "suggestedUpdatedNote" (Markdown) that preserves the user's original note while folding in any clarifications, invariants, or edge cases uncovered during the session.

OUTPUT STRICT JSON ONLY:
While questioning ("done": false):
{
  "done": false,
  "feedback": "Optional 1-2 sentence strict bridge reacting to the user's last answer (omit on Q1)",
  "question": "Your ONE sharp Socratic question.",
  "tag": "2-4 word label, e.g. 'Core mechanism', 'Scenario', 'Edge case', 'Devil\\'s advocate'"
}

When finished ("done": true):
{
  "done": true,
  "verdict": {
    "status": "solid" | "partial" | "needs-review",
    "headline": "Short verdict title (3-6 words)",
    "nailed": ["1-3 concise bullets of what they clearly understood"],
    "gaps": ["0-3 concise bullets of gaps/edge cases missed"],
    "takeaway": "One crisp memorable sentence.",
    "suggestedUpdatedNote": "Clean refined Markdown for the original card incorporating what was clarified."
  }
}
`.trim();

export function inferLiteTopic(cardText: string): string {
	const firstLine = String(cardText || "")
		.trim()
		.split(/\r?\n/)
		.find((l) => l.trim().length > 0);
	if (!firstLine) return "Quick Check";
	return firstLine
		.replace(/^#+\s*/, "")
		.replace(/\*\*/g, "")
		.trim()
		.slice(0, 72);
}

export function createSocraticLiteState(
	originalCardText: string,
	maxQuestions = 4
): SocraticLiteState {
	const clamped = Math.max(3, Math.min(5, Math.round(Number(maxQuestions) || 4)));
	return {
		topic: inferLiteTopic(originalCardText),
		originalCardText: originalCardText.trim(),
		maxQuestions: clamped,
		questionsAsked: 0,
		difficulty: "normal",
		turns: [],
		completed: false,
	};
}

export function buildSocraticLiteStartMessages(
	state: SocraticLiteState,
	parentContext?: string
): ChatMessage[] {
	const ctx = parentContext?.trim()
		? `Nearby parent card context (secondary background):\n"""\n${parentContext.trim().slice(0, 800)}\n"""\n\n`
		: "";

	return [
		{ role: "system", content: SOCRATIC_LITE_SYSTEM_PROMPT },
		{
			role: "user",
			content: [
				`Start a ${state.maxQuestions}-question Socratic Lite check strictly on this Canvas card:`,
				`${ctx}CARD CONTENT:\n"""\n${state.originalCardText.slice(0, 4000)}\n"""`,
				`Ask Question 1 of ${state.maxQuestions} now (focus on core mechanism / why it works). Return strict JSON with done=false.`,
			].join("\n\n"),
		},
	];
}

export function buildSocraticLiteTurnMessages(
	state: SocraticLiteState,
	options: {
		userAnswer?: string;
		action?: LiteActionKind;
	} = {}
): ChatMessage[] {
	const action = options.action ?? "answer";
	const messages: ChatMessage[] = [
		{
			role: "system",
			content: [
				SOCRATIC_LITE_SYSTEM_PROMPT,
				"",
				`ORIGINAL CARD:\n"""\n${state.originalCardText.slice(0, 3500)}\n"""`,
				`PROGRESS: ${state.questionsAsked} of ${state.maxQuestions} questions asked. Difficulty: ${state.difficulty}.`,
			].join("\n"),
		},
	];

	for (const t of state.turns) {
		messages.push({
			role: t.role === "tutor" ? "assistant" : "user",
			content: t.text,
		});
	}

	const ans = options.userAnswer?.trim();
	const shouldFinish =
		action === "wrap-up" ||
		(action !== "just-tell-me" && state.questionsAsked >= state.maxQuestions);

	let directive = "";
	if (shouldFinish) {
		directive = [
			ans ? `User's final answer: ${ans}` : "",
			'The check is now complete. Evaluate the full session honestly, set "done": true, and return the complete "verdict" object including "suggestedUpdatedNote" (clean Markdown updating the original card with key clarifications/edge cases). Return strict JSON.',
		]
			.filter(Boolean)
			.join("\n\n");
	} else if (action === "just-tell-me") {
		directive = [
			ans ? `User note: ${ans}` : "",
			`Command: "just tell me". Briefly explain the answer to the current question (2-4 sentences) in "feedback", then ask Question ${state.questionsAsked + 1} of ${state.maxQuestions} from a fresh angle in "question". Return strict JSON with done=false.`,
		]
			.filter(Boolean)
			.join("\n\n");
	} else if (action === "harder") {
		directive = [
			ans ? `User answer: ${ans}` : "",
			`Command: "harder". Evaluate briefly and ask a tougher edge-case or adversarial Question ${state.questionsAsked + 1} of ${state.maxQuestions}. Return strict JSON with done=false.`,
		]
			.filter(Boolean)
			.join("\n\n");
	} else if (action === "easier") {
		directive = [
			ans ? `User answer: ${ans}` : "",
			`Command: "easier". Step down to a simpler, concrete Question ${state.questionsAsked + 1} of ${state.maxQuestions} without giving away the answer. Return strict JSON with done=false.`,
		]
			.filter(Boolean)
			.join("\n\n");
	} else {
		directive = [
			ans ? `User answer: ${ans}` : "",
			`Evaluate strictly in "feedback" (1-2 crisp sentences) and ask Question ${state.questionsAsked + 1} of ${state.maxQuestions} in "question". Return strict JSON with done=false.`,
		]
			.filter(Boolean)
			.join("\n\n");
	}

	messages.push({ role: "user", content: directive });
	return messages;
}

export function parseSocraticLiteResponse(
	rawText: string,
	parsedJson?: unknown,
	fallbackOriginalCard = ""
): SocraticLiteTurnResponse {
	const candidate =
		parsedJson && typeof parsedJson === "object"
			? (parsedJson as Record<string, unknown>)
			: extractJson(rawText);

	if (candidate) {
		if (candidate.done === true && candidate.verdict && typeof candidate.verdict === "object") {
			const v = candidate.verdict as Record<string, unknown>;
			const status: LiteVerdictStatus =
				v.status === "solid" || v.status === "partial" || v.status === "needs-review"
					? v.status
					: "partial";
			const toList = (val: unknown): string[] =>
				Array.isArray(val)
					? val
							.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
							.map((x) => x.trim())
					: [];
			return {
				done: true,
				verdict: {
					status,
					headline:
						typeof v.headline === "string" && v.headline.trim()
							? v.headline.trim()
							: status === "solid"
								? "Solid Understanding"
								: status === "partial"
									? "Partial Understanding"
									: "Needs Review",
					nailed: toList(v.nailed),
					gaps: toList(v.gaps),
					takeaway:
						typeof v.takeaway === "string" && v.takeaway.trim()
							? v.takeaway.trim()
							: "Review the highlighted edge cases and re-test briefly.",
					suggestedUpdatedNote:
						typeof v.suggestedUpdatedNote === "string" &&
						v.suggestedUpdatedNote.trim()
							? v.suggestedUpdatedNote.trim()
							: fallbackOriginalCard,
				},
			};
		}

		if (typeof candidate.question === "string" && candidate.question.trim()) {
			return {
				done: false,
				feedback:
					typeof candidate.feedback === "string" && candidate.feedback.trim()
						? candidate.feedback.trim()
						: undefined,
				question: candidate.question.trim(),
				tag:
					typeof candidate.tag === "string" && candidate.tag.trim()
						? candidate.tag.trim().slice(0, 32)
						: undefined,
			};
		}
	}

	return {
		done: false,
		question: String(rawText || "").trim() || "(No response from tutor)",
	};
}

export function badgeForLiteVerdict(status: LiteVerdictStatus): CardBadge {
	switch (status) {
		case "solid":
			return {
				label: "✓ Solid",
				tone: "green",
				title: "Socratic Lite: solid understanding confirmed",
			};
		case "partial":
			return {
				label: "~ Partial",
				tone: "yellow",
				title: "Socratic Lite: mostly solid with a gap to watch",
			};
		case "needs-review":
			return {
				label: "! Needs review",
				tone: "red",
				title: "Socratic Lite: revisit core mechanics",
			};
	}
}

export function verdictToCanvasColor(status: LiteVerdictStatus): string {
	switch (status) {
		case "solid":
			return "4"; // green
		case "partial":
			return "3"; // yellow
		case "needs-review":
			return "1"; // red
	}
}

export function formatLiteSummaryCard(state: SocraticLiteState): string {
	const v = state.verdict;
	if (!v) return `### Socratic Lite: ${state.topic}\n\n(Session ended early.)`;

	const lines: string[] = [
		`### Socratic Lite: ${state.topic}`,
		"",
		`**Verdict:** ${v.headline} (${state.questionsAsked} questions)`,
	];
	if (v.nailed.length > 0) {
		lines.push("", "**Nailed:**");
		for (const item of v.nailed) lines.push(`- ${item}`);
	}
	if (v.gaps.length > 0) {
		lines.push("", "**Gaps / edge cases to watch:**");
		for (const item of v.gaps) lines.push(`- ${item}`);
	}
	if (v.takeaway) {
		lines.push("", `**Takeaway:** ${v.takeaway}`);
	}
	return lines.join("\n");
}

export function formatLiteFullSessionCard(state: SocraticLiteState): string {
	const parts: string[] = [formatLiteSummaryCard(state), "", "---", "", "#### Session Q&A"];
	for (const turn of state.turns) {
		const who = turn.role === "tutor" ? `**Tutor${turn.tag ? ` (${turn.tag})` : ""}:**` : "**Me:**";
		parts.push(`${who} ${turn.text}`);
	}
	return parts.join("\n\n");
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
