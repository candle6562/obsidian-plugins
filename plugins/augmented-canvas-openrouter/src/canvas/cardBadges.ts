// Pure, dependency-free top-right card badge model for Obsidian Canvas cards.
// Persisted on node data as `ac_badge` so badges survive Canvas save/reload
// without polluting card Markdown or mutating user-written notes.

import type {
	MasteryLevel,
	SocraticSessionState,
	SubskillState,
} from "../socratic/state.ts";
import { computeOverallProgress } from "../socratic/state.ts";
import type { SocraticActionKind } from "../socratic/protocol.ts";
import type { TreeNodeKind } from "../importer/conversationToTree.ts";

export type CardBadgeTone =
	| "neutral"
	| "purple"
	| "green"
	| "cyan"
	| "yellow"
	| "orange"
	| "red"
	| "blue";

export interface CardBadge {
	label: string;
	tone: CardBadgeTone;
	title?: string;
}

export type MarginCriticStatus = "silent" | "disagreement" | "deepen";

const VALID_TONES = new Set<CardBadgeTone>([
	"neutral",
	"purple",
	"green",
	"cyan",
	"yellow",
	"orange",
	"red",
	"blue",
]);

const MAX_BADGE_LABEL_LEN = 36;

export function normalizeCardBadge(raw: unknown): CardBadge | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.label !== "string") return null;
	const label = obj.label.trim().replace(/\s+/g, " ").slice(0, MAX_BADGE_LABEL_LEN);
	if (!label) return null;
	const tone: CardBadgeTone = VALID_TONES.has(obj.tone as CardBadgeTone)
		? (obj.tone as CardBadgeTone)
		: "neutral";
	const badge: CardBadge = { label, tone };
	if (typeof obj.title === "string" && obj.title.trim()) {
		badge.title = obj.title.trim().slice(0, 140);
	}
	return badge;
}

export function masteryLevelToBadgeTone(level: MasteryLevel): CardBadgeTone {
	switch (level) {
		case 0:
			return "neutral";
		case 1:
			return "red";
		case 2:
			return "orange";
		case 3:
			return "yellow";
		case 4:
			return "cyan";
		case 5:
			return "green";
	}
}

export function badgeForSocraticHub(state: SocraticSessionState): CardBadge {
	const pct = computeOverallProgress(state);
	switch (state.phase) {
		case "diagnostic":
			return {
				label: `Diagnostic · ${state.diagnosticCount} asked`,
				tone: "purple",
				title: "Socratic diagnostic placement in progress",
			};
		case "teaching":
			return {
				label: `Teaching · ${pct}% (target ${state.targetLevel}/5)`,
				tone: "purple",
				title: `Active Socratic session — difficulty: ${state.difficulty}`,
			};
		case "final-assessment":
			return {
				label: "Final Assessment",
				tone: "cyan",
				title: "Integrative mixed assessment across all subskills",
			};
		case "completed":
			return {
				label: `Mastered · ${pct}%`,
				tone: "green",
				title: "Socratic session completed",
			};
	}
}

export function badgeForSubskill(
	subskill: SubskillState,
	options: { isFocus?: boolean; isWeakest?: boolean } = {}
): CardBadge {
	const tone = masteryLevelToBadgeTone(subskill.level);
	if (options.isFocus) {
		return {
			label: `${subskill.level}/5 · Focus`,
			tone,
			title: `Current focus subskill (${subskill.name})`,
		};
	}
	if (subskill.level >= 5) {
		return {
			label: "5/5 · Mastery",
			tone: "green",
			title: "Can teach and handle edge cases",
		};
	}
	if (subskill.level >= 4) {
		return {
			label: "4/5 · Independent",
			tone: "cyan",
			title: "Can apply independently",
		};
	}
	if (options.isWeakest) {
		return {
			label: `${subskill.level}/5 · Weakest`,
			tone: subskill.level === 0 ? "red" : tone,
			title: "Lowest-mastery subskill on this board",
		};
	}
	return {
		label: `${subskill.level}/5`,
		tone,
		title: `Mastery level ${subskill.level} of 5`,
	};
}

export function badgeForTutorTurn(options: {
	phase?: SocraticSessionState["phase"];
	edgeLabel?: string;
	action?: SocraticActionKind;
	hasMisconception?: boolean;
}): CardBadge {
	if (options.hasMisconception) {
		return {
			label: "! Misconception",
			tone: "red",
			title: "Misconception spotted — worth re-testing in spaced review",
		};
	}
	if (options.action === "spaced-review") {
		return {
			label: "Spaced Review",
			tone: "yellow",
			title: "Unprompted retrieval check from an earlier subskill",
		};
	}
	if (options.action === "just-tell-me") {
		return {
			label: "Direct Answer",
			tone: "blue",
			title: "One-turn Socratic override",
		};
	}
	if (options.phase === "diagnostic") {
		return {
			label: options.edgeLabel?.trim()
				? options.edgeLabel.trim().slice(0, MAX_BADGE_LABEL_LEN)
				: "Diagnostic",
			tone: "purple",
			title: "Diagnostic placement question",
		};
	}
	if (options.phase === "final-assessment") {
		return {
			label: "Final Exam",
			tone: "cyan",
			title: "Integrative final assessment question",
		};
	}
	if (options.edgeLabel?.trim()) {
		const lbl = options.edgeLabel.trim();
		const tone: CardBadgeTone = /devil/i.test(lbl)
			? "orange"
			: /level\s*up/i.test(lbl)
				? "green"
				: /review/i.test(lbl)
					? "yellow"
					: "purple";
		return {
			label: lbl.slice(0, MAX_BADGE_LABEL_LEN),
			tone,
		};
	}
	return {
		label: "Tutor Probe",
		tone: "purple",
	};
}

export function badgeForUserAnswer(): CardBadge {
	return {
		label: "My Answer",
		tone: "neutral",
		title: "Your Socratic response card",
	};
}

export function badgeForImportedNode(
	kind?: TreeNodeKind,
	level?: MasteryLevel
): CardBadge {
	switch (kind) {
		case "root":
			return { label: "Topic Root", tone: "purple" };
		case "branch":
			return { label: "Branch", tone: "purple" };
		case "subskill":
			return level !== undefined
				? { label: `${level}/5`, tone: masteryLevelToBadgeTone(level) }
				: { label: "Subskill", tone: "purple" };
		case "insight":
			return { label: "Insight", tone: "cyan" };
		case "decision":
			return { label: "✓ Decision", tone: "green" };
		case "open-question":
			return { label: "? Open Question", tone: "yellow" };
		case "misconception":
			return { label: "! Misconception", tone: "red" };
		case "question":
			return { label: "Q&A", tone: "neutral" };
		default:
			return { label: "Note", tone: "neutral" };
	}
}

/**
 * Reusable badge presets for an opt-in Live Margin Critic trigger
 * (silent when accurate, amber when disagreeing, purple when deepening).
 */
export function badgeForMarginCritic(status: MarginCriticStatus): CardBadge {
	switch (status) {
		case "silent":
			return {
				label: "✓ Checked · Silent",
				tone: "green",
				title: "Checked by Margin Critic — note looks solid",
			};
		case "disagreement":
			return {
				label: "⚡ Disagreement spotted",
				tone: "yellow",
				title: "Margin Critic spotted a possible flaw or contradiction",
			};
		case "deepen":
			return {
				label: "+ Deeper angle",
				tone: "purple",
				title: "Margin Critic found an edge case or concept worth exploring",
			};
	}
}
