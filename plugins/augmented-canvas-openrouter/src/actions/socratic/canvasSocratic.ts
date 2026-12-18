// Live Socratic Tutor actions wired to Obsidian Canvas and the preview-gated
// OpenRouter client (`src/llm/pluginApi.ts`).
//
// Supports:
// - Diagnostic -> Skill Map hub + Mastery Heatmap (0-5) subskill fan-out
// - Always-visible bottom card action buttons & top-right status badges
// - Auto-forked Red Misconception side-nodes + targeted Misconception Drilling
// - Non-Socratic "Rabbit Hole" Tangent Forks (no mastery impact)
// - Converging "Boss Node" Final Assessment from all subskill branches
// - 1-click Distill Branch -> Permanent Obsidian Markdown Vault Note
// - Portable CLI-compatible `save state` / `resume from:`

import { App, Notice, TFile } from "obsidian";
import type { Canvas, CanvasNode } from "../../obsidian/canvas-internal";
import { visitNodeAndAncestors } from "../../obsidian/canvasUtil";
import { readNodeContent } from "../../obsidian/fileUtil";
import type { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { getActiveCanvas, randomHexString } from "../../utils";
import {
	calcCardHeight,
	computeTreeLayout,
	findNonOverlappingChildPosition,
	type LayoutNodeSpec,
} from "../../canvas/treeLayout.ts";
import {
	createChildCardOnCanvas,
	createFileSideCardOnCanvas,
	createSideCardOnCanvas,
	findCanvasNodeById,
	getClearOriginForCanvas,
	getExistingNodeRects,
	materializeTreeOnCanvas,
} from "../../canvas/canvasMaterializer.ts";
import {
	badgeForSocraticHub,
	badgeForSubskill,
	badgeForTutorTurn,
	badgeForUserAnswer,
} from "../../canvas/cardBadges.ts";
import {
	renderBadgeOnNode,
	setCanvasNodeBadge,
	syncCanvasCardBadges,
} from "../../canvas/badgeDom";
import {
	createInitialSessionState,
	formatSaveStateBlock,
	formatSkillMapCard,
	formatSubskillCard,
	isReadyForFinalAssessment,
	isSocraticHubText,
	masteryToCanvasColor,
	parseSaveStateBlock,
	parseSkillMapCard,
	type MasteryLevel,
	type SocraticSessionState,
} from "../../socratic/state.ts";
import {
	applyTurnUpdate,
	buildDiagnosticStartMessages,
	buildDistillBranchMessages,
	buildMisconceptionDrillMessages,
	buildTangentAnswerMessages,
	buildTutorTurnMessages,
	parseSocraticTurnResponse,
	sanitizeVaultFileName,
	type ConversationTurn,
	type SocraticActionKind,
} from "../../socratic/protocol.ts";

export interface SocraticHubMatch {
	hubNode: CanvasNode;
	state: SocraticSessionState;
	branchHistory: ConversationTurn[];
	activeSubskillId: string | null;
}

function colorForMastery(
	level: MasteryLevel,
	settings: AugmentedCanvasSettings
): string | undefined {
	return settings.socraticMasteryHeatmap ? masteryToCanvasColor(level) : undefined;
}

function hubMetaFlags(state: SocraticSessionState) {
	return {
		socratic_role: "hub",
		socratic_has_misconceptions: state.misconceptions.length > 0,
		socratic_ready_for_boss: isReadyForFinalAssessment(state),
	};
}

/**
 * Walk ancestors of `node` to locate the owning Socratic Skill Map hub card
 * and reconstruct chronological branch history (root -> leaf).
 */
export async function findSocraticHubForNode(
	node: CanvasNode
): Promise<SocraticHubMatch | null> {
	let hubNode: CanvasNode | null = null;
	let state: SocraticSessionState | null = null;
	let activeSubskillId: string | null = null;
	const collectedBottomUp: Array<{
		node: CanvasNode;
		text: string;
		role: "user" | "assistant";
		edgeLabel?: string;
	}> = [];

	await visitNodeAndAncestors(node, async (n, _depth, edgeLabel) => {
		const canvasNode = n as CanvasNode;
		const text = (await readNodeContent(canvasNode))?.trim() || "";
		const data: any = canvasNode.getData?.() || {};

		// Never cross out of a tangent fork back into Socratic mastery tracking.
		if (data.ac_tangent_role) return false;

		if (!activeSubskillId && typeof data.socratic_subskill_id === "string") {
			activeSubskillId = data.socratic_subskill_id;
		}

		if (isSocraticHubText(text)) {
			const parsed = parseSkillMapCard(text);
			if (parsed) {
				hubNode = canvasNode;
				state = parsed;
				return false;
			}
		}

		if (text) {
			collectedBottomUp.push({
				node: canvasNode,
				text,
				role: data.chat_role === "assistant" ? "assistant" : "user",
				edgeLabel,
			});
		}
		return true;
	});

	if (!hubNode || !state) return null;

	const branchHistory: ConversationTurn[] = collectedBottomUp
		.reverse()
		.map((entry) => ({
			role: entry.role,
			content: entry.text,
			edgeLabel: entry.edgeLabel,
		}));

	return {
		hubNode,
		state,
		branchHistory,
		activeSubskillId,
	};
}

export async function isNodeInSocraticSession(
	node: CanvasNode
): Promise<boolean> {
	if (!node) return false;
	const data: any = node.getData?.() || {};
	if (typeof data.socratic_role === "string") return true;
	const match = await findSocraticHubForNode(node);
	return match !== null;
}

/**
 * Start a brand new Socratic Tutor session on the active Canvas.
 * Places the Skill Map hub card and asks Diagnostic Question #1 below it.
 */
export async function startSocraticSession(
	app: App,
	settings: AugmentedCanvasSettings,
	options: {
		topic: string;
		targetLevel?: 4 | 5;
		seedNode?: CanvasNode;
	}
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas) {
		new Notice("Open a Canvas first to start a Socratic Tutor session.");
		return;
	}
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return;
	}

	const seedText = options.seedNode
		? (await readNodeContent(options.seedNode))?.trim()
		: undefined;
	const initialState = createInitialSessionState(
		options.topic,
		options.targetLevel ?? settings.socraticDefaultTargetLevel ?? 4
	);

	new Notice(`Starting Socratic Tutor on "${initialState.topic}"...`);

	const messages = buildDiagnosticStartMessages(initialState, seedText);
	let response: { text: string; json?: any };
	try {
		response = await sendNonStreaming(app, settings, messages, {
			isJSON: true,
		});
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) {
			new Notice(`Socratic Tutor error: ${msg}`);
		}
		return;
	}

	const turn = parseSocraticTurnResponse(response.text, response.json);
	const { nextState } = applyTurnUpdate(initialState, turn, "answer");

	const hubWidth = 640;
	const hubText = formatSkillMapCard(nextState);
	const qText = turn.reply;
	const qWidth = 440;

	const origin = options.seedNode
		? findNonOverlappingChildPosition(
				getExistingNodeRects(canvas),
				{
					x: options.seedNode.x,
					y: options.seedNode.y,
					width: options.seedNode.width,
					height: options.seedNode.height,
				},
				{ width: hubWidth, height: calcCardHeight(hubText, hubWidth) + 46 }
			)
		: getClearOriginForCanvas(canvas);

	const rootSpec: LayoutNodeSpec = {
		id: "socratic-hub",
		text: hubText,
		width: hubWidth,
		height: calcCardHeight(hubText, hubWidth) + 46,
		color: "6",
		role: "assistant",
		meta: {
			...hubMetaFlags(nextState),
			ac_badge: badgeForSocraticHub(nextState),
		},
		children: [
			{
				id: "diag-q1",
				text: qText,
				width: qWidth,
				height: Math.max(150, calcCardHeight(qText, qWidth) + 44),
				color: "6",
				role: "assistant",
				edgeLabel: turn.edgeLabel || "Diagnostic 1",
				meta: {
					socratic_role: "tutor-turn",
					ac_badge: badgeForTutorTurn({
						phase: "diagnostic",
						edgeLabel: turn.edgeLabel || "Diagnostic 1",
					}),
				},
			},
		],
	};

	const layout = computeTreeLayout(rootSpec, {
		originX: origin.x + (options.seedNode ? hubWidth / 2 : 0),
		originY: origin.y,
	});

	const { nodesByLayoutId } = await materializeTreeOnCanvas(canvas, layout);
	const hubCard = nodesByLayoutId.get("socratic-hub");
	const q1Card = nodesByLayoutId.get("diag-q1");

	if (options.seedNode && hubCard) {
		const data = canvas.getData();
		canvas.importData({
			nodes: data.nodes,
			edges: [
				...data.edges,
				{
					id: `socratic-seed-${randomHexString(10)}`,
					fromNode: options.seedNode.id,
					fromSide: "bottom",
					toNode: hubCard.id,
					toSide: "top",
					label: "Socratic session",
					isGenerated: true,
				},
			],
		});
		await canvas.requestSave();
	}

	if (q1Card) {
		canvas.deselectAll();
		canvas.selectOnly(q1Card, false);
	}

	new Notice("Socratic diagnostic started. Click Reply on the card to answer!");
}

/**
 * Create an empty user answer card linked directly below the selected tutor
 * card and immediately focus it for typing.
 */
export async function spawnSocraticAnswerCard(
	app: App,
	selectedNode: CanvasNode
): Promise<CanvasNode | null> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !selectedNode) return null;

	const data: any = selectedNode.getData?.() || {};
	const subskillId =
		typeof data.socratic_subskill_id === "string"
			? data.socratic_subskill_id
			: undefined;

	return createChildCardOnCanvas(canvas, selectedNode, {
		text: "",
		width: 420,
		height: 175,
		role: "user",
		edgeLabel: "My answer",
		meta: {
			socratic_role: "user-answer",
			ac_badge: badgeForUserAnswer(),
			...(subskillId ? { socratic_subskill_id: subskillId } : {}),
		},
		focus: true,
		selectAndEdit: true,
	});
}

/**
 * Advance a Socratic Tutor session from the currently selected Canvas card.
 * - Updates the Skill Map hub card & badge in place.
 * - Fans out color-coded subskill branches cleanly when diagnostic finishes.
 * - Auto-forks a Red Misconception side-node if a misconception is spotted.
 * - Attaches the next tutor card under the active branch without overlaps.
 */
export async function advanceSocraticTurn(
	app: App,
	settings: AugmentedCanvasSettings,
	selectedNode: CanvasNode,
	options: {
		action?: SocraticActionKind;
		userMessage?: string;
		targetSubskillId?: string;
	} = {}
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !selectedNode) return;
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return;
	}

	await canvas.requestSave();

	const match = await findSocraticHubForNode(selectedNode);
	if (!match) {
		new Notice(
			"This card is not connected to a Socratic Tutor hub. Start a Socratic session first."
		);
		return;
	}

	const action = options.action ?? "answer";
	const stateForPrompt: SocraticSessionState = {
		...match.state,
		currentSubskillId:
			options.targetSubskillId ||
			match.activeSubskillId ||
			match.state.currentSubskillId,
	};

	const messages = buildTutorTurnMessages(stateForPrompt, match.branchHistory, {
		action,
		userMessage: options.userMessage,
		targetSubskillId: options.targetSubskillId,
	});

	new Notice(`Socratic Tutor (${action})...`);

	let response: { text: string; json?: any };
	try {
		response = await sendNonStreaming(app, settings, messages, {
			isJSON: true,
		});
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) {
			new Notice(`Socratic Tutor error: ${msg}`);
		}
		return;
	}

	const turn = parseSocraticTurnResponse(response.text, response.json);
	const { nextState, shouldSpawnBranches, leveledUpSubskills } = applyTurnUpdate(
		stateForPrompt,
		turn,
		action
	);

	let parentForReply: CanvasNode = selectedNode;

	// If diagnostic just finished (or unspawned subskills appeared), fan out
	// color-coded subskill root cards cleanly beneath the hub card.
	if (shouldSpawnBranches) {
		const unspawned = nextState.subskills.filter((s) => !s.branchNodeId);
		if (unspawned.length > 0) {
			const existingRects = getExistingNodeRects(canvas);
			const hubRect = {
				x: match.hubNode.x,
				y: match.hubNode.y,
				width: match.hubNode.width,
				height: match.hubNode.height,
			};
			const maxExistingY = existingRects.reduce(
				(max, r) => Math.max(max, r.y + r.height),
				hubRect.y + hubRect.height
			);

			const weakestLevel = nextState.subskills.reduce(
				(min, s) => Math.min(min, s.level),
				5
			);
			const branchSpecs: LayoutNodeSpec[] = unspawned.map((sub) => {
				const isFocus = sub.id === nextState.currentSubskillId;
				const isWeakest = !isFocus && sub.level === weakestLevel && sub.level < 4;
				const cardText = formatSubskillCard(sub, isFocus, nextState.targetLevel);
				return {
					id: `sub-${sub.id}`,
					text: cardText,
					width: 380,
					height: Math.max(155, calcCardHeight(cardText, 380) + 46),
					color: colorForMastery(sub.level, settings),
					role: "assistant",
					edgeLabel: `Level ${sub.level}/5`,
					meta: {
						socratic_role: "subskill",
						socratic_subskill_id: sub.id,
						ac_badge: badgeForSubskill(sub, { isFocus, isWeakest }),
					},
				};
			});

			const fanLayout = computeTreeLayout(branchSpecs, {
				originX: hubRect.x + hubRect.width / 2,
				originY: maxExistingY + 110,
				forestGap: 56,
			});

			const { nodesByLayoutId } = await materializeTreeOnCanvas(canvas, fanLayout);

			const canvasData = canvas.getData();
			const hubEdges: object[] = [];
			for (const sub of unspawned) {
				const subCard = nodesByLayoutId.get(`sub-${sub.id}`);
				if (!subCard) continue;
				sub.branchNodeId = subCard.id;
				hubEdges.push({
					id: `sub-edge-${sub.id}-${randomHexString(8)}`,
					fromNode: match.hubNode.id,
					fromSide: "bottom",
					toNode: subCard.id,
					toSide: "top",
					label: `${sub.level}/5`,
					isGenerated: true,
				});
			}
			if (hubEdges.length > 0) {
				canvas.importData({
					nodes: canvasData.nodes,
					edges: [...canvasData.edges, ...hubEdges],
				});
			}

			const focusSub = nextState.subskills.find(
				(s) => s.id === nextState.currentSubskillId
			);
			if (focusSub?.branchNodeId) {
				const focusCard = findCanvasNodeById(canvas, focusSub.branchNodeId);
				if (focusCard) parentForReply = focusCard;
			}
		}
	}

	// Update existing subskill root cards (text, mastery heatmap color, and badge).
	const weakestNow = nextState.subskills.reduce(
		(min, s) => Math.min(min, s.level),
		5
	);
	for (const sub of nextState.subskills) {
		if (!sub.branchNodeId) continue;
		const subCard = findCanvasNodeById(canvas, sub.branchNodeId);
		if (!subCard) continue;
		const isFocus = sub.id === nextState.currentSubskillId;
		const isWeakest = !isFocus && sub.level === weakestNow && sub.level < 4;
		await subCard.setText(formatSubskillCard(sub, isFocus, nextState.targetLevel));
		subCard.setData({ color: colorForMastery(sub.level, settings) } as any);
		setCanvasNodeBadge(subCard, badgeForSubskill(sub, { isFocus, isWeakest }));
	}

	// Update the Skill Map hub card in place.
	const newHubText = formatSkillMapCard(nextState);
	await match.hubNode.setText(newHubText);
	match.hubNode.setData({
		...hubMetaFlags(nextState),
		ac_badge: badgeForSocraticHub(nextState),
	} as any);
	match.hubNode.moveAndResize({
		x: match.hubNode.x,
		y: match.hubNode.y,
		width: match.hubNode.width,
		height: Math.max(
			match.hubNode.height,
			calcCardHeight(newHubText, match.hubNode.width, 720) + 46
		),
	});
	renderBadgeOnNode(match.hubNode);

	// Auto-fork a Red Misconception side-node to the right of the user's answer!
	if (turn.newMisconception && settings.socraticMisconceptionNodes) {
		const miscText = [
			"#### ! Misconception Logged",
			"",
			turn.newMisconception,
		].join("\n");
		await createSideCardOnCanvas(canvas, selectedNode, {
			text: miscText,
			side: "right",
			width: 360,
			color: "1",
			role: "assistant",
			edgeLabel: "! Misconception",
			meta: {
				socratic_role: "misconception",
				socratic_misconception_text: turn.newMisconception,
				socratic_misconception_resolved: false,
				...(nextState.currentSubskillId
					? { socratic_subskill_id: nextState.currentSubskillId }
					: {}),
				ac_badge: {
					label: "! Misconception",
					tone: "red",
					title: "Auto-flagged misconception — re-test in spaced review",
				},
			},
		});
	}

	if (action === "switch-subskill" && nextState.currentSubskillId) {
		const targetSub = nextState.subskills.find(
			(s) => s.id === nextState.currentSubskillId
		);
		if (targetSub?.branchNodeId) {
			const targetCard = findCanvasNodeById(canvas, targetSub.branchNodeId);
			if (targetCard) parentForReply = targetCard;
		}
	}

	const replyCard = await createChildCardOnCanvas(canvas, parentForReply, {
		text: turn.reply,
		width: 430,
		height: Math.max(155, calcCardHeight(turn.reply, 430) + 46),
		color: turn.newMisconception ? "1" : "6",
		role: "assistant",
		edgeLabel:
			turn.edgeLabel ||
			(action === "spaced-review"
				? "Spaced review"
				: action === "just-tell-me"
					? "Direct explanation"
					: nextState.phase === "diagnostic"
						? `Diagnostic ${nextState.diagnosticCount + 1}`
						: "Tutor"),
		meta: {
			socratic_role:
				nextState.phase === "final-assessment" ? "boss-turn" : "tutor-turn",
			ac_badge: badgeForTutorTurn({
				phase: nextState.phase,
				edgeLabel: turn.edgeLabel,
				action,
				hasMisconception: Boolean(turn.newMisconception),
			}),
			...(nextState.currentSubskillId
				? { socratic_subskill_id: nextState.currentSubskillId }
				: {}),
		},
	});

	canvas.deselectAll();
	canvas.selectOnly(replyCard, false);

	if (leveledUpSubskills.length > 0) {
		new Notice(`Level up: ${leveledUpSubskills.join(", ")}!`);
	}
	if (isReadyForFinalAssessment(nextState) && settings.socraticBossNode) {
		new Notice(
			"All subskills hit target mastery! Click ★ Final Exam on the Skill Map hub to unlock the converging Boss Node."
		);
	}
}

/**
 * Run targeted spaced review drilling open misconceptions (either from the Hub
 * or a specific Red Misconception card).
 */
export async function drillMisconceptions(
	app: App,
	settings: AugmentedCanvasSettings,
	anchorNode: CanvasNode
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !anchorNode) return;
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return;
	}

	const match = await findSocraticHubForNode(anchorNode);
	if (!match) {
		new Notice("Select a card in a Socratic session to drill misconceptions.");
		return;
	}

	const nodeMeta: any = anchorNode.getData?.() || {};
	const specific =
		typeof nodeMeta.socratic_misconception_text === "string"
			? nodeMeta.socratic_misconception_text
			: undefined;

	const messages = buildMisconceptionDrillMessages(match.state, specific);
	new Notice("Starting targeted misconception drill...");

	let response: { text: string; json?: any };
	try {
		response = await sendNonStreaming(app, settings, messages, { isJSON: true });
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) new Notice(`Misconception drill error: ${msg}`);
		return;
	}

	const turn = parseSocraticTurnResponse(response.text, response.json);
	const drillCard = await createChildCardOnCanvas(canvas, anchorNode, {
		text: turn.reply,
		width: 430,
		height: Math.max(155, calcCardHeight(turn.reply, 430) + 46),
		color: "1",
		role: "assistant",
		edgeLabel: turn.edgeLabel || "Misconception drill",
		meta: {
			socratic_role: "tutor-turn",
			ac_badge: {
				label: "↻ Misconception Drill",
				tone: "red",
				title: "Targeted spaced review on a previously logged misconception",
			},
			...(match.activeSubskillId
				? { socratic_subskill_id: match.activeSubskillId }
				: {}),
		},
	});

	canvas.deselectAll();
	canvas.selectOnly(drillCard, false);
}

/**
 * Mark a Red Misconception side-node resolved and remove it from the hub's
 * open misconception list.
 */
export async function resolveMisconceptionCard(
	app: App,
	miscNode: CanvasNode
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !miscNode) return;

	const nodeMeta: any = miscNode.getData?.() || {};
	const miscText: string = nodeMeta.socratic_misconception_text || "";

	miscNode.setData({
		color: "4",
		socratic_misconception_resolved: true,
		ac_badge: {
			label: "✓ Resolved",
			tone: "green",
			title: "Misconception resolved",
		},
	} as any);
	renderBadgeOnNode(miscNode);

	const match = await findSocraticHubForNode(miscNode);
	if (match && miscText) {
		const norm = miscText.toLowerCase();
		const updated: SocraticSessionState = {
			...match.state,
			misconceptions: match.state.misconceptions.filter(
				(m) => m.toLowerCase() !== norm
			),
			subskills: match.state.subskills.map((s) => ({
				...s,
				misconceptions: s.misconceptions.filter((m) => m.toLowerCase() !== norm),
			})),
		};
		await match.hubNode.setText(formatSkillMapCard(updated));
		match.hubNode.setData({
			...hubMetaFlags(updated),
			ac_badge: badgeForSocraticHub(updated),
		} as any);
		renderBadgeOnNode(match.hubNode);
	}

	await canvas.requestSave();
	new Notice("Misconception marked resolved.");
}

/**
 * Fork a non-Socratic "Rabbit Hole" Tangent card to the left of `anchorNode`
 * so the user can explore a side curiosity without affecting mastery scoring.
 */
export async function spawnTangentForkCard(
	app: App,
	settings: AugmentedCanvasSettings,
	anchorNode: CanvasNode
): Promise<CanvasNode | null> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !anchorNode) return null;
	if (!settings.socraticTangentFork) {
		new Notice("Tangent Fork is disabled in plugin settings.");
		return null;
	}

	return createSideCardOnCanvas(canvas, anchorNode, {
		text: "#### ↗ Tangent Question\n\n",
		side: "left",
		width: 390,
		height: 175,
		color: "5",
		role: "user",
		edgeLabel: "Tangent (free Q&A)",
		meta: {
			ac_tangent_role: "question",
			ac_style: "tangent",
			ac_anchor_node_id: anchorNode.id,
			ac_badge: {
				label: "No mastery impact",
				tone: "blue",
				title: "Non-Socratic side exploration",
			},
		},
		focus: true,
		selectAndEdit: true,
	});
}

/**
 * Answer a Tangent Fork card directly (normal non-Socratic explanation) without
 * mutating the Socratic Skill Map.
 */
export async function answerTangentCard(
	app: App,
	settings: AugmentedCanvasSettings,
	tangentNode: CanvasNode
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !tangentNode) return;
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return;
	}

	await canvas.requestSave();
	const meta: any = tangentNode.getData?.() || {};

	// If triggered from a previous tangent answer card, spawn a follow-up question card!
	if (meta.ac_tangent_role === "answer") {
		await createChildCardOnCanvas(canvas, tangentNode, {
			text: "#### ↗ Follow-up Tangent\n\n",
			width: 390,
			height: 165,
			color: "5",
			role: "user",
			edgeLabel: "Follow-up",
			meta: {
				ac_tangent_role: "question",
				ac_style: "tangent",
				ac_anchor_node_id: meta.ac_anchor_node_id,
				ac_badge: {
					label: "No mastery impact",
					tone: "blue",
				},
			},
			focus: true,
			selectAndEdit: true,
		});
		return;
	}

	const questionText = (await readNodeContent(tangentNode))?.trim() || "";
	if (!questionText) {
		new Notice("Type your tangent question inside the card first.");
		return;
	}

	let anchorText = "";
	if (typeof meta.ac_anchor_node_id === "string") {
		const anchor = findCanvasNodeById(canvas, meta.ac_anchor_node_id);
		if (anchor) anchorText = (await readNodeContent(anchor))?.trim() || "";
	}

	new Notice("Answering tangent directly (non-Socratic)...");
	let response: { text: string };
	try {
		response = await sendNonStreaming(
			app,
			settings,
			buildTangentAnswerMessages(anchorText, questionText)
		);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) new Notice(`Tangent error: ${msg}`);
		return;
	}

	const answerBody = `#### Direct Answer (Side Exploration)\n\n${response.text.trim()}`;
	await createChildCardOnCanvas(canvas, tangentNode, {
		text: answerBody,
		width: 400,
		height: Math.max(165, calcCardHeight(answerBody, 400) + 46),
		color: "5",
		role: "assistant",
		edgeLabel: "Direct answer",
		meta: {
			ac_tangent_role: "answer",
			ac_style: "tangent",
			ac_anchor_node_id: meta.ac_anchor_node_id,
			ac_badge: {
				label: "Tangent · Direct",
				tone: "blue",
				title: "Return to your main Socratic branch whenever ready",
			},
		},
	});
}

/**
 * Spawn the Converging "Boss Node" Final Assessment centered below all subskill
 * branches with incoming arrows from EVERY subskill branch.
 */
export async function spawnConvergingBossNode(
	app: App,
	settings: AugmentedCanvasSettings,
	anySessionNode: CanvasNode
): Promise<void> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !anySessionNode) return;
	if (!settings.socraticBossNode) {
		new Notice("Converging Boss Node is disabled in plugin settings.");
		return;
	}
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return;
	}

	const match = await findSocraticHubForNode(anySessionNode);
	if (!match) {
		new Notice("Select a card in a Socratic Tutor session first.");
		return;
	}

	if (!isReadyForFinalAssessment(match.state)) {
		const pending = match.state.subskills
			.filter((s) => s.level < match.state.targetLevel)
			.map((s) => `${s.name} (${s.level}/${match.state.targetLevel})`);
		new Notice(
			`Final Exam unlocks once every subskill reaches ${match.state.targetLevel}/5. Still below target: ${pending.join(", ")}`,
			7000
		);
		return;
	}

	new Notice("Unlocking Final Assessment Boss Node...");
	const messages = buildTutorTurnMessages(match.state, match.branchHistory, {
		action: "final-assessment",
	});

	let response: { text: string; json?: any };
	try {
		response = await sendNonStreaming(app, settings, messages, { isJSON: true });
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) new Notice(`Final Exam error: ${msg}`);
		return;
	}

	const turn = parseSocraticTurnResponse(response.text, response.json);
	const nextState: SocraticSessionState = {
		...match.state,
		phase: "final-assessment",
	};

	// Gather all subskill root cards to converge edges from every branch!
	const subCards: CanvasNode[] = [];
	for (const sub of nextState.subskills) {
		if (!sub.branchNodeId) continue;
		const card = findCanvasNodeById(canvas, sub.branchNodeId);
		if (card) subCards.push(card);
	}

	const allRects = getExistingNodeRects(canvas);
	const maxY = allRects.reduce(
		(max, r) => Math.max(max, r.y + r.height),
		match.hubNode.y + match.hubNode.height
	);
	const centerX =
		subCards.length > 0
			? Math.round(
					subCards.reduce((sum, c) => sum + c.x + c.width / 2, 0) /
						subCards.length
				)
			: Math.round(match.hubNode.x + match.hubNode.width / 2);

	const bossWidth = 580;
	const bossText = `### ★ Final Assessment — Integrative Boss Challenge\n\n${turn.reply}`;
	const bossHeight = Math.max(210, calcCardHeight(bossText, bossWidth) + 52);

	const bossCard = canvas.createTextNode({
		pos: { x: Math.round(centerX - bossWidth / 2), y: Math.round(maxY + 130) },
		size: { width: bossWidth, height: bossHeight },
		text: bossText,
		focus: false,
	});
	bossCard.setData({
		color: "6",
		chat_role: "assistant",
		socratic_role: "boss-turn",
		ac_style: "boss",
		ac_badge: {
			label: "★ Final Exam",
			tone: "purple",
			title: "Integrative mixed assessment across all subskills",
		},
	} as any);
	canvas.addNode(bossCard);

	const sources = subCards.length > 0 ? subCards : [match.hubNode];
	const data = canvas.getData();
	const convergingEdges = sources.map((src, idx) => ({
		id: `boss-edge-${randomHexString(10)}-${idx}`,
		fromNode: src.id,
		fromSide: "bottom",
		toNode: bossCard.id,
		toSide: "top",
		label:
			idx === Math.floor(sources.length / 2)
				? `All ${sources.length} branches converged`
				: undefined,
		isGenerated: true,
	}));

	canvas.importData({
		nodes: data.nodes,
		edges: [...data.edges, ...convergingEdges],
	});

	await match.hubNode.setText(formatSkillMapCard(nextState));
	match.hubNode.setData({
		...hubMetaFlags(nextState),
		ac_badge: badgeForSocraticHub(nextState),
	} as any);

	syncCanvasCardBadges(canvas);
	await canvas.requestSave();

	canvas.deselectAll();
	canvas.selectOnly(bossCard, false);
	new Notice("Final Assessment Boss Node spawned!");
}

/**
 * Walk all descendant cards of a subskill branch, distill them into a crisp
 * permanent Markdown vault note, save it to `settings.distillFolder`, and link
 * it as a Canvas File node beside the branch.
 */
export async function distillBranchToPermanentNote(
	app: App,
	settings: AugmentedCanvasSettings,
	branchNode: CanvasNode
): Promise<TFile | null> {
	const canvas = getActiveCanvas(app);
	if (!canvas || !branchNode) return null;
	if (!settings.socraticDistillToNote) {
		new Notice("Distill Branch → Note is disabled in plugin settings.");
		return null;
	}
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return null;
	}

	const match = await findSocraticHubForNode(branchNode);
	const nodeMeta: any = branchNode.getData?.() || {};
	const subskillId =
		typeof nodeMeta.socratic_subskill_id === "string"
			? nodeMeta.socratic_subskill_id
			: match?.activeSubskillId;
	const subskill = match?.state.subskills.find((s) => s.id === subskillId);
	const topic = match?.state.topic || "Study Session";
	const subskillName =
		subskill?.name ||
		((await readNodeContent(branchNode)) || "")
			.split(/\r?\n/)[0]
			?.replace(/^#+\s*/, "")
			.trim() ||
		"Distilled Branch";

	// Collect this branch root and all its non-tangent descendant cards via BFS.
	const branchTexts: string[] = [];
	const visited = new Set<string>();
	const queue: CanvasNode[] = [branchNode];

	while (queue.length > 0) {
		const cur = queue.shift()!;
		if (visited.has(cur.id)) continue;
		visited.add(cur.id);

		const cMeta: any = cur.getData?.() || {};
		if (cMeta.ac_tangent_role) continue;

		const txt = (await readNodeContent(cur))?.trim();
		if (txt && !isSocraticHubText(txt)) {
			branchTexts.push(txt);
		}

		const outgoing = canvas
			.getEdgesForNode(cur)
			.filter((edge) => edge.from.node.id === cur.id)
			.map((edge) => edge.to.node);
		for (const child of outgoing) {
			if (!visited.has(child.id)) queue.push(child);
		}
	}

	if (branchTexts.length === 0) {
		new Notice("No card text found in this branch to distill.");
		return null;
	}

	new Notice(`Distilling "${subskillName}" (${branchTexts.length} cards) into a vault note...`);

	let response: { text: string };
	try {
		response = await sendNonStreaming(
			app,
			settings,
			buildDistillBranchMessages({
				topic,
				subskillName,
				branchTexts,
				misconceptions: subskill?.misconceptions || [],
			})
		);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		if (!/cancelled/i.test(msg)) new Notice(`Distill error: ${msg}`);
		return null;
	}

	const folder = (settings.distillFolder || "Socratic Notes")
		.trim()
		.replace(/^\/+|\/+$/g, "");
	if (folder && !app.vault.getAbstractFileByPath(folder)) {
		await app.vault.createFolder(folder);
	}

	const baseName = sanitizeVaultFileName(`${topic} - ${subskillName}`);
	let filePath = folder ? `${folder}/${baseName}.md` : `${baseName}.md`;
	let counter = 2;
	while (app.vault.getAbstractFileByPath(filePath)) {
		filePath = folder
			? `${folder}/${baseName} ${counter}.md`
			: `${baseName} ${counter}.md`;
		counter += 1;
	}

	const createdFile = await app.vault.create(filePath, response.text.trim() + "\n");
	await createFileSideCardOnCanvas(canvas, branchNode, createdFile, {
		color: "5",
		edgeLabel: `Distilled (${branchTexts.length} → 1)`,
		meta: {
			ac_badge: {
				label: "Vault Note",
				tone: "cyan",
				title: `Saved permanently to ${filePath}`,
			},
		},
	});

	new Notice(`Saved permanent note: ${filePath}`);
	return createdFile;
}

/**
 * Resume a Socratic session on the active Canvas from a pasted `save state` /
 * `resume from:` block (from CLI or another Canvas).
 */
export async function resumeSocraticSessionFromState(
	app: App,
	settings: AugmentedCanvasSettings,
	rawStateText: string
): Promise<boolean> {
	const canvas = getActiveCanvas(app);
	if (!canvas) {
		new Notice("Open a Canvas first to resume a Socratic session.");
		return false;
	}

	const state = parseSaveStateBlock(rawStateText);
	if (!state) {
		new Notice(
			"Could not parse a Socratic Tutor saved state block (JSON or ASCII skill map)."
		);
		return false;
	}

	const origin = getClearOriginForCanvas(canvas);
	const weakestResumed = state.subskills.reduce(
		(min, s) => Math.min(min, s.level),
		5
	);
	const hubText = formatSkillMapCard(state);
	const rootSpec: LayoutNodeSpec = {
		id: "socratic-hub",
		text: hubText,
		width: 640,
		height: calcCardHeight(hubText, 640) + 46,
		color: "6",
		role: "assistant",
		meta: {
			...hubMetaFlags(state),
			ac_badge: badgeForSocraticHub(state),
		},
		children: state.subskills.map((sub, idx) => {
			const isFocus = sub.id === state.currentSubskillId;
			const isWeakest = !isFocus && sub.level === weakestResumed && sub.level < 4;
			const text = formatSubskillCard(sub, isFocus, state.targetLevel);
			return {
				id: `subskill-${idx + 1}`,
				text,
				width: 390,
				height: Math.max(155, calcCardHeight(text, 390) + 46),
				color: colorForMastery(sub.level, settings),
				role: "assistant",
				edgeLabel: `Level ${sub.level}/5`,
				meta: {
					socratic_role: "subskill",
					socratic_subskill_id: sub.id,
					ac_badge: badgeForSubskill(sub, { isFocus, isWeakest }),
				},
			};
		}),
	};

	const layout = computeTreeLayout(rootSpec, {
		originX: origin.x,
		originY: origin.y,
	});
	const { idMap, nodesByLayoutId } = await materializeTreeOnCanvas(canvas, layout);

	state.subskills.forEach((sub, idx) => {
		const realId = idMap.get(`subskill-${idx + 1}`);
		if (realId) sub.branchNodeId = realId;
	});
	const hubCard = nodesByLayoutId.get("socratic-hub");
	if (hubCard) {
		await hubCard.setText(formatSkillMapCard(state));
		renderBadgeOnNode(hubCard);
		await canvas.requestSave();
	}

	new Notice(
		`Resumed Socratic Tutor: "${state.topic}" (${state.subskills.length} subskills).`
	);
	return true;
}

/**
 * Copy a portable Jane Street `save state` / `resume from:` block for the
 * selected Socratic session to clipboard.
 */
export async function exportSocraticStateForNode(
	selectedNode: CanvasNode
): Promise<string | null> {
	const match = await findSocraticHubForNode(selectedNode);
	if (!match) {
		new Notice("Select any card in a Socratic Tutor tree to export its state.");
		return null;
	}
	const block = formatSaveStateBlock(match.state);
	try {
		if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(block);
			new Notice(
				`Copied Socratic saved state for "${match.state.topic}" to clipboard.`
			);
		} else {
			new Notice("Generated Socratic saved state block.");
		}
	} catch {
		new Notice("Could not write to clipboard; see saved state card.");
	}
	return block;
}
