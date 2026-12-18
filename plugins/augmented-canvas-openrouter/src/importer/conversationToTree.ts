// Pure conversation-to-Canvas-tree conversion for both:
//   1. "topic-tree"     — auto-cluster any conversation into a clean Canvas tree
//   2. "socratic-board" — reconstruct a live-resumable Socratic Tutor Canvas board
//                         with a Skill Map hub, color-coded subskill branches,
//                         and Q&A / misconception cards underneath.

import type { ChatMessage } from "../llm/openrouterClient.ts";
import {
	computeTreeLayout,
	type LayoutNodeSpec,
	type TreeLayoutOptions,
	type TreeLayoutResult,
} from "../canvas/treeLayout.ts";
import {
	badgeForImportedNode,
	badgeForSocraticHub,
	badgeForSubskill,
} from "../canvas/cardBadges.ts";
import {
	clampMasteryLevel,
	formatSkillMapCard,
	formatSubskillCard,
	isReadyForFinalAssessment,
	masteryToCanvasColor,
	slugifySubskillId,
	type SocraticSessionState,
	type SubskillState,
} from "../socratic/state.ts";
import type { ParsedTurn, TranscriptChunk } from "./transcriptParser.ts";

export type ImportMode = "topic-tree" | "socratic-board";

export type TreeNodeKind =
	| "root"
	| "branch"
	| "subskill"
	| "question"
	| "insight"
	| "decision"
	| "open-question"
	| "misconception";

export interface GeneratedTreeNode {
	id: string;
	title: string;
	summary: string;
	kind?: TreeNodeKind;
	edgeLabel?: string;
	level?: number; // 0-5 for socratic-board subskills
	misconceptions?: string[];
	sourceTurns?: number[];
	children?: GeneratedTreeNode[];
}

export interface GeneratedConversationTree {
	topic: string;
	summary?: string;
	targetLevel?: 4 | 5;
	misconceptions?: string[];
	branches: GeneratedTreeNode[];
}

const TOPIC_TREE_SYSTEM_PROMPT = `
You convert a linear conversation transcript into a clean, well-organized Obsidian Canvas tree.

RULES:
- Group related turns into 2-7 top-level topic branches (do NOT create a boring 1-branch linear chain when multiple themes exist).
- Under each branch, create concise child cards for key questions, explanations, insights, decisions, trade-offs, misconceptions, or open questions.
- Preserve important technical details, concrete examples, and conclusions — avoid vague fluff.
- Keep each card readable on a Canvas (2-6 concise sentences or short bullets).
- Tag each node with the turn numbers it came from in "sourceTurns".
- Add short 1-4 word "edgeLabel" strings where helpful (e.g. "trade-off", "follow-up", "counterexample", "decision").
- Return STRICT JSON ONLY matching this exact schema:
{
  "topic": "Short overall topic title",
  "summary": "2-3 sentence synthesis of the whole conversation",
  "branches": [
    {
      "id": "branch-1",
      "title": "Branch heading",
      "summary": "Concise synthesis of this theme",
      "kind": "branch",
      "edgeLabel": "optional short arrow label",
      "sourceTurns": [1, 2],
      "children": [
        {
          "id": "node-1-1",
          "title": "Specific concept / Q&A / decision",
          "summary": "Key details and takeaway",
          "kind": "insight" | "question" | "decision" | "open-question" | "misconception",
          "edgeLabel": "optional short arrow label",
          "sourceTurns": [2],
          "children": []
        }
      ]
    }
  ]
}
`.trim();

const SOCRATIC_BOARD_SYSTEM_PROMPT = `
You convert an existing conversation transcript into a resumable Socratic Tutor Obsidian Canvas skill tree (matching Jane Street's socratic-tutor 0-5 mastery scale).

RULES:
- Identify the overall topic and extract 3-8 concrete subskills discussed or implied in the conversation.
- Honestly estimate the learner's current mastery level (0-5) for each subskill strictly from evidence in the transcript:
  0 unaware, 1 heard of it, 2 can follow along, 3 can do with help, 4 independent, 5 mastery/edge cases.
  Do NOT inflate levels — if a subskill was only explained by the AI and never recalled by the user, cap it at 2.
- Under each subskill branch, place concise child cards summarizing:
  - key questions asked & user answers ("kind": "question")
  - verified insights ("kind": "insight")
  - misconceptions or corrections spotted ("kind": "misconception")
  - a recommended next Socratic probing question ("kind": "open-question") for unfinished subskills.
- Return STRICT JSON ONLY matching this exact schema:
{
  "topic": "Short topic title",
  "summary": "Brief assessment of where the learner stands",
  "targetLevel": 4,
  "misconceptions": ["global list of key misconceptions to re-test"],
  "branches": [
    {
      "id": "subskill-slug",
      "title": "Subskill name",
      "summary": "What has been covered and what remains to prove mastery",
      "kind": "subskill",
      "level": 2,
      "misconceptions": ["subskill-specific misconception if any"],
      "sourceTurns": [1, 2],
      "children": [
        {
          "id": "card-1",
          "title": "Short card title",
          "summary": "Concise content",
          "kind": "question" | "insight" | "misconception" | "open-question",
          "edgeLabel": "short arrow label",
          "sourceTurns": [2],
          "children": []
        }
      ]
    }
  ]
}
`.trim();

export function buildImportChunkMessages(
	chunk: TranscriptChunk,
	mode: ImportMode,
	titleHint?: string
): ChatMessage[] {
	const system =
		mode === "socratic-board"
			? SOCRATIC_BOARD_SYSTEM_PROMPT
			: TOPIC_TREE_SYSTEM_PROMPT;

	const chunkNote =
		chunk.totalChunks > 1
			? `This is chunk ${chunk.chunkIndex} of ${chunk.totalChunks} of a larger conversation. Extract the branches present in this chunk cleanly so chunks can be merged.`
			: "This is the complete conversation transcript.";

	return [
		{ role: "system", content: system },
		{
			role: "user",
			content: [
				titleHint?.trim() ? `Suggested topic title: ${titleHint.trim()}` : "",
				chunkNote,
				"",
				"TRANSCRIPT:",
				chunk.formatted,
			]
				.filter(Boolean)
				.join("\n"),
		},
	];
}

/**
 * Parse and sanitize an LLM response into a GeneratedConversationTree.
 * Never throws: falls back to a deterministic turn-based tree if JSON is malformed.
 */
export function parseGeneratedTreeResponse(
	rawText: string,
	parsedJson: unknown,
	fallbackTurns: ParsedTurn[] = [],
	titleHint?: string
): GeneratedConversationTree {
	const candidate =
		parsedJson && typeof parsedJson === "object"
			? (parsedJson as Record<string, unknown>)
			: extractJson(rawText);

	if (candidate && Array.isArray(candidate.branches) && candidate.branches.length > 0) {
		const seenIds = new Set<string>();
		const sanitizeNode = (
			raw: unknown,
			prefix: string,
			idx: number,
			depth: number
		): GeneratedTreeNode | null => {
			if (!raw || typeof raw !== "object" || depth > 6) return null;
			const obj = raw as Record<string, unknown>;
			const title =
				typeof obj.title === "string" && obj.title.trim()
					? obj.title.trim()
					: `Point ${idx + 1}`;
			const summary =
				typeof obj.summary === "string" ? obj.summary.trim() : "";
			if (!title && !summary) return null;

			let id =
				typeof obj.id === "string" && obj.id.trim()
					? obj.id.trim()
					: `${prefix}-${idx + 1}`;
			while (seenIds.has(id)) id = `${id}-${seenIds.size + 1}`;
			seenIds.add(id);

			const children = Array.isArray(obj.children)
				? obj.children
						.map((c, ci) => sanitizeNode(c, id, ci, depth + 1))
						.filter((c): c is GeneratedTreeNode => c !== null)
				: [];

			return {
				id,
				title,
				summary,
				kind: normalizeKind(obj.kind),
				edgeLabel:
					typeof obj.edgeLabel === "string" && obj.edgeLabel.trim()
						? obj.edgeLabel.trim().slice(0, 48)
						: undefined,
				level:
					obj.level !== undefined && obj.level !== null
						? clampMasteryLevel(obj.level)
						: undefined,
				misconceptions: Array.isArray(obj.misconceptions)
					? obj.misconceptions
							.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
							.map((m) => m.trim())
					: undefined,
				sourceTurns: Array.isArray(obj.sourceTurns)
					? obj.sourceTurns
							.map((n) => Math.floor(Number(n)))
							.filter((n) => Number.isFinite(n) && n > 0)
					: undefined,
				children,
			};
		};

		const branches = candidate.branches
			.map((b, i) => sanitizeNode(b, "branch", i, 0))
			.filter((b): b is GeneratedTreeNode => b !== null);

		if (branches.length > 0) {
			return {
				topic:
					(typeof candidate.topic === "string" && candidate.topic.trim()) ||
					titleHint?.trim() ||
					"Imported Conversation",
				summary:
					typeof candidate.summary === "string" && candidate.summary.trim()
						? candidate.summary.trim()
						: undefined,
				targetLevel: Number(candidate.targetLevel) === 5 ? 5 : 4,
				misconceptions: Array.isArray(candidate.misconceptions)
					? candidate.misconceptions
							.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
							.map((m) => m.trim())
					: undefined,
				branches,
			};
		}
	}

	// Deterministic fallback if the model returned non-JSON.
	return buildDeterministicFallbackTree(fallbackTurns, titleHint);
}

function buildDeterministicFallbackTree(
	turns: ParsedTurn[],
	titleHint?: string
): GeneratedConversationTree {
	const groupSize = Math.max(2, Math.ceil(turns.length / 4));
	const branches: GeneratedTreeNode[] = [];

	for (let i = 0; i < turns.length; i += groupSize) {
		const slice = turns.slice(i, i + groupSize);
		const branchIdx = branches.length + 1;
		branches.push({
			id: `part-${branchIdx}`,
			title: `Part ${branchIdx} (Turns ${slice[0].index}–${slice[slice.length - 1].index})`,
			summary: slice[0].content.slice(0, 180),
			kind: "branch",
			sourceTurns: slice.map((t) => t.index),
			children: slice.map((t) => ({
				id: `turn-${t.index}`,
				title: `${t.speakerLabel} (Turn ${t.index})`,
				summary: t.content.slice(0, 420),
				kind: t.speaker === "user" ? "question" : "insight",
				sourceTurns: [t.index],
				children: [],
			})),
		});
	}

	return {
		topic: titleHint?.trim() || "Imported Conversation",
		summary: `Imported ${turns.length} turns.`,
		branches,
	};
}

/**
 * Deterministically merge multiple chunk trees into a single unified tree,
 * deduplicating branches with matching titles/slugs and combining children.
 */
export function mergeChunkTrees(
	trees: GeneratedConversationTree[],
	titleHint?: string
): GeneratedConversationTree {
	if (trees.length === 0) {
		return { topic: titleHint?.trim() || "Imported Conversation", branches: [] };
	}
	if (trees.length === 1) return trees[0];

	const topic = titleHint?.trim() || trees[0].topic || "Imported Conversation";
	const summaries = trees
		.map((t) => t.summary?.trim())
		.filter((s): s is string => Boolean(s));
	const misconceptions: string[] = [];
	const seenMisc = new Set<string>();

	const mergedBranches: GeneratedTreeNode[] = [];
	const byKey = new Map<string, GeneratedTreeNode>();
	const usedIds = new Set<string>();

	const uniqueId = (base: string): string => {
		let candidate = base || "node";
		let n = 2;
		while (usedIds.has(candidate)) {
			candidate = `${base}-${n++}`;
		}
		usedIds.add(candidate);
		return candidate;
	};

	const rekeySubtree = (node: GeneratedTreeNode): GeneratedTreeNode => ({
		...node,
		id: uniqueId(node.id),
		children: (node.children || []).map(rekeySubtree),
	});

	for (const tree of trees) {
		for (const m of tree.misconceptions || []) {
			const key = m.toLowerCase();
			if (!seenMisc.has(key)) {
				seenMisc.add(key);
				misconceptions.push(m);
			}
		}

		for (const branch of tree.branches) {
			const normKey = branch.title.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ");
			const existing = byKey.get(normKey);
			if (existing) {
				if (branch.summary && !existing.summary.includes(branch.summary)) {
					existing.summary = [existing.summary, branch.summary]
						.filter(Boolean)
						.join("\n\n");
				}
				if (branch.level !== undefined) {
					existing.level = Math.max(existing.level ?? 0, branch.level);
				}
				existing.sourceTurns = Array.from(
					new Set([...(existing.sourceTurns || []), ...(branch.sourceTurns || [])])
				).sort((a, b) => a - b);
				existing.misconceptions = Array.from(
					new Set([
						...(existing.misconceptions || []),
						...(branch.misconceptions || []),
					])
				);
				existing.children = [
					...(existing.children || []),
					...(branch.children || []).map(rekeySubtree),
				];
			} else {
				const cloned = rekeySubtree(branch);
				byKey.set(normKey, cloned);
				mergedBranches.push(cloned);
			}
		}
	}

	return {
		topic,
		summary: summaries.slice(0, 3).join("\n\n") || undefined,
		targetLevel: trees[0].targetLevel ?? 4,
		misconceptions: misconceptions.length ? misconceptions : undefined,
		branches: mergedBranches,
	};
}

export interface CanvasPlanOptions extends TreeLayoutOptions {
	mode: ImportMode;
	includeVerbatimExcerpts?: boolean;
	turnsByIndex?: Map<number, ParsedTurn>;
	useMasteryHeatmap?: boolean;
}

export interface CanvasBoardPlan {
	layout: TreeLayoutResult;
	socraticState?: SocraticSessionState;
}

function kindToColor(kind?: TreeNodeKind): string | undefined {
	switch (kind) {
		case "misconception":
			return "1"; // red
		case "open-question":
			return "3"; // yellow
		case "decision":
			return "4"; // green
		case "insight":
			return "5"; // cyan
		case "branch":
			return "6"; // purple
		default:
			return undefined;
	}
}

function formatVerbatimFooter(
	sourceTurns: number[] | undefined,
	turnsByIndex: Map<number, ParsedTurn> | undefined
): string {
	if (!sourceTurns?.length || !turnsByIndex?.size) return "";
	const snippets: string[] = [];
	for (const idx of sourceTurns.slice(0, 3)) {
		const turn = turnsByIndex.get(idx);
		if (!turn) continue;
		const trimmed =
			turn.content.length > 260
				? `${turn.content.slice(0, 260)}…`
				: turn.content;
		snippets.push(`> **${turn.speakerLabel} (Turn ${turn.index}):** ${trimmed.replace(/\n/g, "\n> ")}`);
	}
	return snippets.length ? `\n\n${snippets.join("\n>\n")}` : "";
}

function formatChildCard(
	node: GeneratedTreeNode,
	options: CanvasPlanOptions
): string {
	const badge =
		node.kind === "misconception"
			? "! "
			: node.kind === "open-question"
				? "? "
				: node.kind === "decision"
					? "✓ "
					: "";
	const header = `#### ${badge}${node.title}`;
	const turnsTag = node.sourceTurns?.length
		? `\n\n*Turns: ${node.sourceTurns.join(", ")}*`
		: "";
	const verbatim = options.includeVerbatimExcerpts
		? formatVerbatimFooter(node.sourceTurns, options.turnsByIndex)
		: "";
	return [header, node.summary].filter(Boolean).join("\n\n") + turnsTag + verbatim;
}

/**
 * Convert a GeneratedConversationTree into a deterministic, non-overlapping
 * Obsidian Canvas layout plan (with live Socratic Skill Map state when in
 * `socratic-board` mode).
 */
export function buildCanvasBoardPlan(
	tree: GeneratedConversationTree,
	options: CanvasPlanOptions
): CanvasBoardPlan {
	const convertChildren = (
		children: GeneratedTreeNode[] | undefined,
		extraMeta?: Record<string, unknown>
	): LayoutNodeSpec[] =>
		(children || []).map((child) => ({
			id: child.id,
			text: formatChildCard(child, options),
			width: 390,
			color: kindToColor(child.kind),
			role: child.kind === "question" ? "user" : "assistant",
			edgeLabel: child.edgeLabel,
			meta: {
				...(extraMeta || {}),
				imported_kind: child.kind || "insight",
				ac_badge: badgeForImportedNode(child.kind || "insight"),
			},
			children: convertChildren(child.children, extraMeta),
		}));

	if (options.mode === "socratic-board") {
		const subskills: SubskillState[] = tree.branches.map((branch, idx) => ({
			id: slugifySubskillId(branch.title, idx),
			name: branch.title,
			level: clampMasteryLevel(branch.level ?? 1),
			checksPassed: clampMasteryLevel(branch.level ?? 1) >= 4 ? 2 : 0,
			misconceptions: branch.misconceptions ? [...branch.misconceptions] : [],
			notes: branch.summary || undefined,
			branchNodeId: `subskill-root-${idx + 1}`,
		}));

		const weakest = [...subskills].sort((a, b) => a.level - b.level)[0];
		const allMisc = Array.from(
			new Set([
				...(tree.misconceptions || []),
				...subskills.flatMap((s) => s.misconceptions),
			])
		);

		const socraticState: SocraticSessionState = {
			version: 1,
			topic: tree.topic,
			targetLevel: tree.targetLevel === 5 ? 5 : 4,
			phase: "teaching",
			diagnosticCount: 3,
			currentSubskillId: weakest?.id ?? null,
			difficulty: "normal",
			turnCount: 0,
			subskills,
			misconceptions: allMisc,
			coveredSummary: tree.summary ? [tree.summary] : [],
		};

		const weakestLevel = subskills.reduce(
			(min, s) => Math.min(min, s.level),
			5
		);
		const useHeatmap = options.useMasteryHeatmap !== false;
		const rootSpec: LayoutNodeSpec = {
			id: "socratic-hub",
			text: formatSkillMapCard(socraticState),
			width: 640,
			color: "6",
			role: "assistant",
			meta: {
				socratic_role: "hub",
				socratic_has_misconceptions: socraticState.misconceptions.length > 0,
				socratic_ready_for_boss: isReadyForFinalAssessment(socraticState),
				ac_badge: badgeForSocraticHub(socraticState),
			},
			children: tree.branches.map((branch, idx) => {
				const sub = subskills[idx];
				const isFocus = sub.id === socraticState.currentSubskillId;
				const isWeakest = !isFocus && sub.level === weakestLevel && sub.level < 4;
				return {
					id: sub.branchNodeId!,
					text: formatSubskillCard(sub, isFocus, socraticState.targetLevel),
					width: 410,
					color: useHeatmap ? masteryToCanvasColor(sub.level) : undefined,
					role: "assistant",
					edgeLabel: `Level ${sub.level}/5`,
					meta: {
						socratic_role: "subskill",
						socratic_subskill_id: sub.id,
						ac_badge: badgeForSubskill(sub, { isFocus, isWeakest }),
					},
					children: convertChildren(branch.children, {
						socratic_role: "imported-turn",
						socratic_subskill_id: sub.id,
					}),
				};
			}),
		};

		return {
			layout: computeTreeLayout(rootSpec, options),
			socraticState,
		};
	}

	// Standard topic-tree mode
	const rootText = [
		`## ${tree.topic}`,
		tree.summary || "",
	]
		.filter(Boolean)
		.join("\n\n");

	const rootSpec: LayoutNodeSpec = {
		id: "import-root",
		text: rootText,
		width: 520,
		color: "6",
		role: "assistant",
		meta: {
			imported_kind: "root",
			ac_badge: badgeForImportedNode("root"),
		},
		children: tree.branches.map((branch) => ({
			id: branch.id,
			text: [
				`### ${branch.title}`,
				branch.summary,
				options.includeVerbatimExcerpts
					? formatVerbatimFooter(branch.sourceTurns, options.turnsByIndex).trim()
					: "",
			]
				.filter(Boolean)
				.join("\n\n"),
			width: 410,
			color: kindToColor(branch.kind || "branch"),
			role: "assistant",
			edgeLabel: branch.edgeLabel,
			meta: {
				imported_kind: branch.kind || "branch",
				ac_badge: badgeForImportedNode(branch.kind || "branch"),
			},
			children: convertChildren(branch.children),
		})),
	};

	return {
		layout: computeTreeLayout(rootSpec, options),
	};
}

function normalizeKind(raw: unknown): TreeNodeKind | undefined {
	const valid: TreeNodeKind[] = [
		"root",
		"branch",
		"subskill",
		"question",
		"insight",
		"decision",
		"open-question",
		"misconception",
	];
	return valid.includes(raw as TreeNodeKind) ? (raw as TreeNodeKind) : undefined;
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
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}
