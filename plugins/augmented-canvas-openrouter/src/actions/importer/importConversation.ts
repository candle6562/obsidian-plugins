// Import a linear conversation dump (pasted transcript or chosen note) and
// auto-generate a structured, non-overlapping Obsidian Canvas tree via the
// preview-gated OpenRouter client (`src/llm/pluginApi.ts`).

import { App, Notice } from "obsidian";
import type { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { getActiveCanvas } from "../../utils";
import {
	getClearOriginForCanvas,
	materializeTreeOnCanvas,
} from "../../canvas/canvasMaterializer.ts";
import { formatSkillMapCard } from "../../socratic/state.ts";
import {
	chunkTranscript,
	parseTranscript,
	type ParsedTurn,
} from "../../importer/transcriptParser.ts";
import {
	buildCanvasBoardPlan,
	buildImportChunkMessages,
	mergeChunkTrees,
	parseGeneratedTreeResponse,
	type GeneratedConversationTree,
	type ImportMode,
} from "../../importer/conversationToTree.ts";

export interface ImportConversationInput {
	rawText: string;
	mode: ImportMode;
	titleHint?: string;
	includeVerbatimExcerpts?: boolean;
	maxCharsPerChunk?: number;
}

export async function importConversationToCanvas(
	app: App,
	settings: AugmentedCanvasSettings,
	input: ImportConversationInput
): Promise<boolean> {
	const canvas = getActiveCanvas(app);
	if (!canvas) {
		new Notice("Open a Canvas first to import a conversation.");
		return false;
	}
	if (!settings.apiKey?.trim()) {
		new Notice("Please set your OpenRouter API key in the plugin settings.");
		return false;
	}

	const turns = parseTranscript(input.rawText);
	if (turns.length === 0) {
		new Notice("Paste or select a non-empty conversation first.");
		return false;
	}

	const chunks = chunkTranscript(turns, input.maxCharsPerChunk ?? 18000);
	const turnsByIndex = new Map<number, ParsedTurn>();
	for (const turn of turns) turnsByIndex.set(turn.index, turn);

	new Notice(
		`Structuring ${turns.length} turns (${chunks.length} ${
			chunks.length === 1 ? "chunk" : "chunks"
		}) into a Canvas tree...`
	);

	const chunkTrees: GeneratedConversationTree[] = [];
	for (const chunk of chunks) {
		const messages = buildImportChunkMessages(chunk, input.mode, input.titleHint);
		let response: { text: string; json?: any };
		try {
			response = await sendNonStreaming(app, settings, messages, {
				isJSON: true,
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (/cancelled/i.test(msg)) {
				new Notice("Conversation import cancelled.");
				return false;
			}
			new Notice(`Import error on chunk ${chunk.chunkIndex}/${chunk.totalChunks}: ${msg}`);
			return false;
		}
		chunkTrees.push(
			parseGeneratedTreeResponse(
				response.text,
				response.json,
				chunk.turns,
				input.titleHint
			)
		);
	}

	const merged = mergeChunkTrees(chunkTrees, input.titleHint);
	const origin = getClearOriginForCanvas(canvas);
	const plan = buildCanvasBoardPlan(merged, {
		mode: input.mode,
		originX: origin.x,
		originY: origin.y,
		includeVerbatimExcerpts: Boolean(input.includeVerbatimExcerpts),
		turnsByIndex,
		useMasteryHeatmap: settings.socraticMasteryHeatmap,
	});

	const { idMap, nodesByLayoutId } = await materializeTreeOnCanvas(
		canvas,
		plan.layout
	);

	// In socratic-board mode, persist real Canvas node IDs into the hub state
	// so live tutoring updates the right subskill cards immediately!
	if (plan.socraticState) {
		for (const sub of plan.socraticState.subskills) {
			if (sub.branchNodeId) {
				const realId = idMap.get(sub.branchNodeId);
				if (realId) sub.branchNodeId = realId;
			}
		}
		const hubCard = nodesByLayoutId.get("socratic-hub");
		if (hubCard) {
			await hubCard.setText(formatSkillMapCard(plan.socraticState));
			await canvas.requestSave();
		}
	}

	new Notice(
		`Generated Canvas tree "${merged.topic}" (${plan.layout.nodes.length} cards, ${plan.layout.edges.length} links).`
	);
	return true;
}
