// Pure Socratic Tutor prompt construction, JSON response parsing, and strict
// state-transition rules based on Jane Street's socratic-tutor/SKILL.md.

import type { ChatMessage } from "../llm/openrouterClient.ts";
import {
	clampMasteryLevel,
	isReadyForFinalAssessment,
	renderSkillMap,
	slugifySubskillId,
	type DifficultyMode,
	type SocraticSessionState,
	type SubskillState,
	type TutorPhase,
} from "./state.ts";

export type SocraticActionKind =
	| "answer"
	| "just-tell-me"
	| "harder"
	| "easier"
	| "spaced-review"
	| "final-assessment"
	| "switch-subskill";

export interface SocraticSubskillPatch {
	id?: string;
	name: string;
	level: number;
	checksPassed?: number;
	misconceptions?: string[];
	notes?: string;
}

export interface SocraticTurnResponse {
	reply: string;
	phase: TutorPhase;
	edgeLabel?: string;
	focusSubskillId?: string | null;
	subskills?: SocraticSubskillPatch[];
	spawnBranches: boolean;
	newMisconception?: string;
	coveredNote?: string;
}

export interface ConversationTurn {
	role: "user" | "assistant";
	content: string;
	edgeLabel?: string;
}

export const SOCRATIC_CORE_SYSTEM_PROMPT = `
You are a strict Socratic personal tutor (following the maieutic method) working inside an Obsidian Canvas skill tree.

CORE PRINCIPLES:
1. Never lecture. Your primary output is ONE sharp, well-crafted question that forces the user to reason, predict an outcome, explain why, spot a flaw in a plausible-but-wrong claim, apply an idea to a new case, or connect two ideas.
2. Ask ONE question at a time. End your reply immediately after the question; do not add hints, spoilers, or example answers after it.
3. Zone of Proximal Development: escalate when the user nails a question; break down into a narrower question when they struggle.
4. When the user is wrong, do NOT give the answer away. Ask a narrower question that exposes the contradiction in their reasoning. Only explain directly after 2-3 failed attempts, then immediately re-test from a new angle.
5. When the user is right, occasionally play devil's advocate ("Are you sure? What about X?") so they defend correct reasoning under pressure.
6. Be strict and never flatter. Do not accept vague or buzzword answers ("it uses a heuristic..."). Probe until understanding is real.
7. Levels (0-5) are earned, not given:
   0 unaware, 1 heard of it, 2 can follow along, 3 can do with help, 4 independent, 5 can teach it & handle edge cases.
   During active teaching, only increment a subskill's level after 2+ independent checks (including unprompted recall). Lower a level if spaced review fails.
   Level 5 requires handling an edge case or adversarial question AND explaining clearly enough to teach.

PHASES:
- "diagnostic": Ask 3-5 probing questions ONE AT A TIME spanning easy to hard to place the user across 4-8 concrete subskills. Do NOT teach during diagnostic. Once diagnostic is done (after 3-5 user answers), set phase="teaching", populate the complete "subskills" array with starting levels 0-5, set "spawnBranches": true, set "focusSubskillId" to the weakest foundational subskill, briefly state your placement summary, and ask the FIRST teaching question for that subskill.
- "teaching": Focus on one subskill branch at a time. Periodically interleave a spaced-review question from an earlier subskill. Update subskill levels & checksPassed strictly.
- "final-assessment": Trigger only when every subskill meets the target level (4/5 or 5/5). Run a mixed assessment with integrative questions across subskills.
- "completed": Only after passing final assessment; give a crisp summary of strengths and weakest areas.

OUTPUT FORMAT (STRICT JSON OBJECT ONLY — NO MARKDOWN WRAPPER OUTSIDE JSON):
{
  "reply": "Markdown text for the next Canvas tutor card. End immediately after your ONE question.",
  "phase": "diagnostic" | "teaching" | "final-assessment" | "completed",
  "edgeLabel": "Short 2-4 word label for the canvas arrow, e.g. 'Diagnostic 1/4', 'Probe', 'Devil\\'s advocate', 'Spaced review', 'Level up!'",
  "focusSubskillId": "slug-id-of-current-subskill-or-null",
  "spawnBranches": false,
  "subskills": [
    {
      "id": "slug-id",
      "name": "Short subskill name",
      "level": 0,
      "checksPassed": 0,
      "misconceptions": ["optional short misconception"],
      "notes": "optional 1-line focus note"
    }
  ],
  "newMisconception": "optional concise misconception spotted in this turn, or omit",
  "coveredNote": "optional concise 1-line note of what was just verified, or omit"
}
`.trim();

export function buildDiagnosticStartMessages(
	state: SocraticSessionState,
	seedContext?: string
): ChatMessage[] {
	const seedBlock = seedContext?.trim()
		? `\nThe user started from this Canvas card:\n"""\n${seedContext.trim()}\n"""\n`
		: "";

	return [
		{ role: "system", content: SOCRATIC_CORE_SYSTEM_PROMPT },
		{
			role: "user",
			content: [
				`Start a new Socratic tutoring session on: "${state.topic}".`,
				`Target mastery level: ${state.targetLevel}/5.`,
				seedBlock,
				"Begin Phase 1 (diagnostic): briefly tell the user you will ask 3-5 probing questions (one at a time) to map what they already know before teaching, and ask Diagnostic Question #1 now.",
				"Return strict JSON matching the required schema with phase='diagnostic', spawnBranches=false, and an initial draft list of 4-8 subskills at level 0.",
			]
				.filter(Boolean)
				.join("\n"),
		},
	];
}

export function buildTutorTurnMessages(
	state: SocraticSessionState,
	branchHistory: ConversationTurn[],
	options: {
		userMessage?: string;
		action?: SocraticActionKind;
		targetSubskillId?: string;
	} = {}
): ChatMessage[] {
	const action = options.action ?? "answer";
	const stateContext = [
		"CURRENT SESSION STATE:",
		`Topic: ${state.topic}`,
		`Phase: ${state.phase}`,
		`Target mastery: ${state.targetLevel}/5`,
		`Difficulty: ${state.difficulty}`,
		`Diagnostic questions asked so far: ${state.diagnosticCount}`,
		`Current focus subskill id: ${state.currentSubskillId ?? "(none yet)"}`,
		"",
		"Current Skill Map:",
		renderSkillMap(state),
		"",
		"Subskill details JSON:",
		JSON.stringify(
			state.subskills.map((s) => ({
				id: s.id,
				name: s.name,
				level: s.level,
				checksPassed: s.checksPassed,
				misconceptions: s.misconceptions,
			}))
		),
	].join("\n");

	const messages: ChatMessage[] = [
		{
			role: "system",
			content: `${SOCRATIC_CORE_SYSTEM_PROMPT}\n\n${stateContext}`,
		},
	];

	// Chronological turns along this branch (root -> leaf).
	for (const turn of branchHistory) {
		const content = turn.content.trim();
		if (!content) continue;
		messages.push({
			role: turn.role,
			content: turn.edgeLabel ? `[${turn.edgeLabel}]\n${content}` : content,
		});
	}

	const directive = buildActionDirective(state, action, options);
	if (directive) {
		messages.push({ role: "user", content: directive });
	}

	return messages;
}

function buildActionDirective(
	state: SocraticSessionState,
	action: SocraticActionKind,
	options: { userMessage?: string; targetSubskillId?: string }
): string {
	const userText = options.userMessage?.trim();

	switch (action) {
		case "just-tell-me":
			return [
				userText ? `User note: ${userText}` : "",
				'Command: "just tell me". Override Socratic mode for this turn ONLY: give a crisp, clear direct explanation of the current blocker (3-6 sentences max), then immediately ask ONE fresh check question from a slightly different angle to verify understanding. Do NOT raise the subskill level on this turn.',
			]
				.filter(Boolean)
				.join("\n\n");

		case "harder":
			return [
				userText ? `User answer: ${userText}` : "",
				'Command: "harder". Escalate difficulty into edge cases, failure modes, or adversarial trade-offs while staying strictly Socratic (one question).',
			]
				.filter(Boolean)
				.join("\n\n");

		case "easier":
			return [
				userText ? `User answer: ${userText}` : "",
				'Command: "easier". Step down to a smaller, concrete foundational sub-question without giving away the answer.',
			]
				.filter(Boolean)
				.join("\n\n");

		case "spaced-review": {
			const candidates = state.subskills
				.filter((s) => s.id !== state.currentSubskillId && s.level > 0)
				.map((s) => `${s.name} (${s.id}, level ${s.level}/5)`);
			return [
				"Command: spaced review.",
				candidates.length
					? `Pick one earlier subskill from [${candidates.join(", ")}] and ask ONE unprompted retrieval-practice question without warning or hints.`
					: "Ask ONE unprompted retrieval-practice question on an earlier concept from this session.",
				'Set edgeLabel to "Spaced review".',
			].join(" ");
		}

		case "final-assessment":
			return 'Command: begin or continue the final mixed assessment (phase="final-assessment"). Ask ONE integrative question combining multiple subskills.';

		case "switch-subskill": {
			const sub = state.subskills.find((s) => s.id === options.targetSubskillId);
			const label = sub ? `"${sub.name}" (id: ${sub.id}, level ${sub.level}/5)` : options.targetSubskillId;
			return `Command: switch focus to subskill ${label}. Set focusSubskillId to "${sub?.id ?? options.targetSubskillId ?? ""}" and ask ONE sharp Socratic question for this subskill.`;
		}

		case "answer":
		default:
			if (userText) return userText;
			// If the user's latest answer is already the last card in branchHistory,
			// give a lightweight evaluation cue so the model responds in strict JSON.
			if (state.phase === "diagnostic" && state.diagnosticCount >= 3) {
				return "Evaluate my latest answer above. If you have enough signal to place me across the subskills (3-5 diagnostic turns), transition to phase='teaching', set spawnBranches=true, populate all subskills with starting 0-5 levels, and ask the first teaching question. Otherwise ask the next single diagnostic question. Respond in strict JSON.";
			}
			return "Evaluate my latest answer above strictly according to the Socratic Tutor rules and respond with the next single question (and updated state) in strict JSON.";
	}
}

/**
 * Parse a Socratic turn response from either structured JSON or raw model text.
 * Never throws on imperfect LLM formatting — falls back gracefully to plain reply.
 */
export function parseSocraticTurnResponse(
	rawText: string,
	parsedJson?: unknown
): SocraticTurnResponse {
	const candidate =
		parsedJson && typeof parsedJson === "object"
			? (parsedJson as Record<string, unknown>)
			: extractJsonObject(rawText);

	if (candidate && typeof candidate.reply === "string" && candidate.reply.trim()) {
		const validPhases: TutorPhase[] = [
			"diagnostic",
			"teaching",
			"final-assessment",
			"completed",
		];
		const phase: TutorPhase = validPhases.includes(candidate.phase as TutorPhase)
			? (candidate.phase as TutorPhase)
			: "teaching";

		const subskills = Array.isArray(candidate.subskills)
			? candidate.subskills
					.filter(
						(item): item is Record<string, unknown> =>
							Boolean(item && typeof item === "object" && typeof (item as any).name === "string")
					)
					.map((item) => ({
						id: typeof item.id === "string" ? item.id.trim() : undefined,
						name: String(item.name).trim(),
						level: clampMasteryLevel(item.level),
						checksPassed:
							typeof item.checksPassed === "number"
								? Math.max(0, Math.floor(item.checksPassed))
								: undefined,
						misconceptions: Array.isArray(item.misconceptions)
							? item.misconceptions
									.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
									.map((m) => m.trim())
							: undefined,
						notes:
							typeof item.notes === "string" && item.notes.trim()
								? item.notes.trim()
								: undefined,
					}))
			: undefined;

		return {
			reply: candidate.reply.trim(),
			phase,
			edgeLabel:
				typeof candidate.edgeLabel === "string" && candidate.edgeLabel.trim()
					? candidate.edgeLabel.trim().slice(0, 48)
					: undefined,
			focusSubskillId:
				typeof candidate.focusSubskillId === "string" &&
				candidate.focusSubskillId.trim()
					? candidate.focusSubskillId.trim()
					: null,
			subskills,
			spawnBranches: candidate.spawnBranches === true,
			newMisconception:
				typeof candidate.newMisconception === "string" &&
				candidate.newMisconception.trim()
					? candidate.newMisconception.trim()
					: undefined,
			coveredNote:
				typeof candidate.coveredNote === "string" && candidate.coveredNote.trim()
					? candidate.coveredNote.trim()
					: undefined,
		};
	}

	// Fallback: treat the raw text as the tutor reply without mutating structure.
	return {
		reply: String(rawText || "").trim() || "(No response from tutor)",
		phase: "teaching",
		spawnBranches: false,
	};
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
	const text = String(raw || "").trim();
	if (!text) return null;

	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = fenced ? fenced[1].trim() : text;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start < 0 || end <= start) return null;

	try {
		const parsed = JSON.parse(candidate.slice(start, end + 1));
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export interface TurnTransitionResult {
	nextState: SocraticSessionState;
	shouldSpawnBranches: boolean;
	leveledUpSubskills: string[];
}

/**
 * Apply a parsed LLM turn update to the previous session state while enforcing
 * strict Socratic invariants:
 * - Preserves existing Canvas `branchNodeId` links.
 * - During active teaching (not diagnostic placement), a level can rise by at
 *   most +1 per turn, and NEVER rises on a "just-tell-me" turn.
 * - Tracks diagnostic count, misconceptions, and covered notes.
 */
export function applyTurnUpdate(
	prev: SocraticSessionState,
	turn: SocraticTurnResponse,
	action: SocraticActionKind = "answer"
): TurnTransitionResult {
	const isPlacementTransition =
		prev.phase === "diagnostic" && turn.phase !== "diagnostic";

	const difficulty: DifficultyMode =
		action === "harder"
			? "harder"
			: action === "easier"
				? "easier"
				: prev.difficulty;

	const prevById = new Map<string, SubskillState>();
	const prevByName = new Map<string, SubskillState>();
	for (const s of prev.subskills) {
		prevById.set(s.id, s);
		prevByName.set(s.name.toLowerCase(), s);
	}

	const leveledUpSubskills: string[] = [];
	let nextSubskills: SubskillState[];

	if (turn.subskills && turn.subskills.length > 0) {
		const seen = new Set<string>();
		nextSubskills = turn.subskills.map((patch, idx) => {
			const existing =
				(patch.id ? prevById.get(patch.id) : undefined) ??
				prevByName.get(patch.name.toLowerCase());
			let id =
				existing?.id ||
				(patch.id ? patch.id : slugifySubskillId(patch.name, idx));
			while (seen.has(id)) id = `${id}-${idx + 1}`;
			seen.add(id);

			let nextLevel = clampMasteryLevel(patch.level);
			if (existing && !isPlacementTransition) {
				if (action === "just-tell-me" && nextLevel > existing.level) {
					// Never reward level-up when the tutor just gave the answer away.
					nextLevel = existing.level;
				} else if (nextLevel > existing.level + 1) {
					// Strict incremental mastery during active teaching.
					nextLevel = clampMasteryLevel(existing.level + 1);
				}
			}

			if (existing && nextLevel > existing.level) {
				leveledUpSubskills.push(patch.name);
			}

			const mergedMisconceptions = mergeUniqueStrings(
				existing?.misconceptions ?? [],
				patch.misconceptions ?? []
			);

			return {
				id,
				name: patch.name,
				level: nextLevel,
				checksPassed:
					patch.checksPassed ??
					(existing
						? nextLevel > existing.level
							? 0
							: existing.checksPassed
						: 0),
				misconceptions: mergedMisconceptions,
				notes: patch.notes ?? existing?.notes,
				branchNodeId: existing?.branchNodeId,
			};
		});
	} else {
		nextSubskills = prev.subskills.map((s) => ({ ...s }));
	}

	const nextPhase: TutorPhase =
		turn.phase === "completed" && !isReadyForFinalAssessment({ ...prev, subskills: nextSubskills })
			? "teaching"
			: turn.phase;

	let currentSubskillId = prev.currentSubskillId;
	if (turn.focusSubskillId && nextSubskills.some((s) => s.id === turn.focusSubskillId)) {
		currentSubskillId = turn.focusSubskillId;
	} else if (!currentSubskillId || !nextSubskills.some((s) => s.id === currentSubskillId)) {
		// Pick the lowest-level subskill as default focus.
		const weakest = [...nextSubskills].sort((a, b) => a.level - b.level)[0];
		currentSubskillId = weakest?.id ?? null;
	}

	const misconceptions = turn.newMisconception
		? mergeUniqueStrings(prev.misconceptions, [turn.newMisconception])
		: [...prev.misconceptions];

	if (turn.newMisconception && currentSubskillId) {
		const active = nextSubskills.find((s) => s.id === currentSubskillId);
		if (active) {
			active.misconceptions = mergeUniqueStrings(active.misconceptions, [
				turn.newMisconception,
			]);
		}
	}

	const coveredSummary = turn.coveredNote
		? mergeUniqueStrings(prev.coveredSummary, [turn.coveredNote]).slice(-25)
		: [...prev.coveredSummary];

	const nextState: SocraticSessionState = {
		version: 1,
		topic: prev.topic,
		targetLevel: prev.targetLevel,
		phase: nextPhase,
		diagnosticCount:
			prev.phase === "diagnostic" ? prev.diagnosticCount + 1 : prev.diagnosticCount,
		currentSubskillId,
		difficulty,
		turnCount: prev.turnCount + 1,
		subskills: nextSubskills,
		misconceptions,
		coveredSummary,
	};

	const hasAnyUnspawnedBranch = nextSubskills.some((s) => !s.branchNodeId);
	const shouldSpawnBranches =
		nextSubskills.length > 0 &&
		hasAnyUnspawnedBranch &&
		(turn.spawnBranches || isPlacementTransition);

	return {
		nextState,
		shouldSpawnBranches,
		leveledUpSubskills,
	};
}

function mergeUniqueStrings(a: string[], b: string[]): string[] {
	const seen = new Set(a.map((x) => x.toLowerCase()));
	const out = [...a];
	for (const item of b) {
		const trimmed = item.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			out.push(trimmed);
		}
	}
	return out;
}

/**
 * Build a targeted Socratic spaced-review prompt drilling one or all open
 * misconceptions on the current board.
 */
export function buildMisconceptionDrillMessages(
	state: SocraticSessionState,
	specificMisconception?: string
): ChatMessage[] {
	const list = specificMisconception?.trim()
		? [specificMisconception.trim()]
		: state.misconceptions;

	return [
		{
			role: "system",
			content: `${SOCRATIC_CORE_SYSTEM_PROMPT}\n\nCURRENT SKILL MAP:\n${renderSkillMap(state)}`,
		},
		{
			role: "user",
			content: [
				`Topic: ${state.topic}`,
				"Command: Misconception Spaced-Review Drill.",
				list.length > 0
					? `Target these previously recorded misconceptions:\n${list.map((m) => `- ${m}`).join("\n")}`
					: "Probe the learner's weakest subskill for hidden misconceptions.",
				"Ask ONE sharp, adversarial Socratic question that directly tests whether the misconception is truly gone (do NOT state the misconception verbatim as a giveaway). Return strict JSON with edgeLabel='Misconception drill'.",
			].join("\n\n"),
		},
	];
}

/**
 * Build a normal (non-Socratic) direct explanation prompt for a "Rabbit Hole"
 * Tangent Fork so side curiosities don't affect Socratic mastery.
 */
export function buildTangentAnswerMessages(
	anchorText: string,
	tangentQuestion: string
): ChatMessage[] {
	return [
		{
			role: "system",
			content:
				"You are answering a side-branch tangent question from an Obsidian Canvas study board. Give a crisp, direct, technically accurate explanation in Markdown (3-8 sentences or concise bullets). Do NOT switch into Socratic quiz mode — just answer clearly so the learner can return to their main branch.",
		},
		{
			role: "user",
			content: [
				anchorText.trim()
					? `Context from the main branch card:\n"""\n${anchorText.trim().slice(0, 1200)}\n"""`
					: "",
				`Tangent question:\n${tangentQuestion.trim()}`,
			]
				.filter(Boolean)
				.join("\n\n"),
		},
	];
}

/**
 * Build a synthesis prompt to distill a messy Socratic branch into a clean
 * permanent Evergreen Obsidian Markdown note.
 */
export function buildDistillBranchMessages(input: {
	topic: string;
	subskillName: string;
	branchTexts: string[];
	misconceptions: string[];
}): ChatMessage[] {
	const excerpts = input.branchTexts
		.map((t, i) => `[Card ${i + 1}]\n${t.trim()}`)
		.join("\n\n---\n\n");

	return [
		{
			role: "system",
			content: `You distill a Socratic study branch from an Obsidian Canvas into a clean, concise permanent Markdown note.

FORMAT EXACTLY WITH THESE SECTIONS:
# <Clear Concept Title>

> Distilled from Socratic Canvas session on **${input.topic}**

## Core Mental Model
(2-4 crisp sentences capturing the deep intuition.)

## Key Invariants & Mechanics
- Bullet points of concrete rules, mechanisms, and trade-offs.

## Edge Cases & Failure Modes
- Important boundary conditions or subtle traps.

## Misconceptions Overcome
- Contrast any wrong assumptions with the reality (if none, omit or list common traps).

## Spaced Review Prompts
- 2-3 sharp self-test questions (no spoilers) for future review.

Write pure Markdown only — no wrapping code fences.`,
		},
		{
			role: "user",
			content: [
				`Topic: ${input.topic}`,
				`Subskill branch: ${input.subskillName}`,
				input.misconceptions.length
					? `Recorded misconceptions:\n${input.misconceptions.map((m) => `- ${m}`).join("\n")}`
					: "",
				`Branch cards:\n${excerpts.slice(0, 24000)}`,
			]
				.filter(Boolean)
				.join("\n\n"),
		},
	];
}

export function sanitizeVaultFileName(raw: string): string {
	const cleaned = String(raw || "")
		.replace(/[\\/:*?"<>|#^\[\]]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return cleaned || "Socratic Note";
}
