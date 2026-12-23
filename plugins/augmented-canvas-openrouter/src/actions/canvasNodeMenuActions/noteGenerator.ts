import { App, ItemView, Notice } from "obsidian";
import { CanvasNode } from "../../obsidian/canvas-internal";
import {
	CanvasView,
	calcHeight,
	createNode,
} from "../../obsidian/canvas-patches";
import { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { visitNodeAndAncestors } from "../../obsidian/canvasUtil";
import { readNodeContent } from "../../obsidian/fileUtil";
import { streamResponse } from "../../llm/pluginApi.ts";
import {
	buildCanvasMessages,
	extractSystemPromptFromNodes,
	type CanvasContextNode,
} from "../../llm/context.ts";
import { contextLimitForModel } from "../../llm/models.ts";
import { logDebug } from "../../logDebug.ts";

/**
 * Color for assistant notes: 6 == purple
 */
const assistantColor = "6";

/**
 * Height to use for placeholder note
 */
const placeholderNoteHeight = 60;

/**
 * Height to use for new empty note
 */
const emptyNoteHeight = 100;

const NOTE_MAX_WIDTH = 400;
export const NOTE_MIN_HEIGHT = 400;
export const NOTE_INCR_HEIGHT_STEP = 150;

export function getTokenLimit(settings: AugmentedCanvasSettings): number {
	const modelLimit = contextLimitForModel(settings.apiModel);
	return settings.maxInputTokens
		? Math.min(settings.maxInputTokens, modelLimit)
		: modelLimit;
}

export function noteGenerator(
	app: App,
	settings: AugmentedCanvasSettings,
	fromNode?: CanvasNode,
	toNode?: CanvasNode
) {
	const canCallAI = () => {
		if (!settings.apiKey) {
			new Notice("Please set your OpenRouter API key in the plugin settings");
			return false;
		}
		return true;
	};

	const getActiveCanvas = () => {
		const maybeCanvasView = app.workspace.getActiveViewOfType(
			ItemView
		) as CanvasView | null;
		return maybeCanvasView ? maybeCanvasView["canvas"] : null;
	};

	/** Explicitly selected context only: the selected node and its ancestors. */
	const collectContext = async (node: CanvasNode): Promise<CanvasContextNode[]> => {
		const collected: CanvasContextNode[] = [];
		await visitNodeAndAncestors(node, async (n, _depth, edgeLabel) => {
			const canvasNode = n as CanvasNode;
			const text = (await readNodeContent(canvasNode))?.trim();
			if (!text) return true;
			const nodeData = canvasNode.getData();
			collected.push({
				text,
				role: nodeData.chat_role === "assistant" ? "assistant" : "user",
				edgeLabel,
			});
			return true;
		});
		return collected;
	};

	const buildMessages = async (
		node: CanvasNode,
		{
			systemPrompt,
			prompt,
		}: { systemPrompt?: string; prompt?: string } = {}
	) => {
		const contextNodes = await collectContext(node);
		return buildCanvasMessages({
			nodes: contextNodes,
			systemPrompt:
				systemPrompt ||
				extractSystemPromptFromNodes(contextNodes) ||
				settings.systemPrompt,
			prompt,
			model: settings.apiModel,
			maxInputTokens: settings.maxInputTokens,
			maxDepth: settings.maxDepth,
		});
	};

	const generateNote = async (
		question?: string,
		options: { edgeLabel?: string; skipPreview?: boolean } = {}
	) => {
		if (!canCallAI()) return;

		logDebug("Creating AI note");

		const canvas = getActiveCanvas();
		if (!canvas) {
			logDebug("No active canvas");
			return;
		}

		await canvas.requestFrame();

		let node: CanvasNode;
		if (!fromNode) {
			const selection = canvas.selection;
			if (selection?.size !== 1) return;
			const values = Array.from(selection.values());
			node = values[0];
		} else {
			node = fromNode;
		}

		if (!node) return;

		// Last typed characters might not be applied to note yet
		await canvas.requestSave();
		await sleep(200);

		const { messages, tokenCount } = await buildMessages(node, {
			prompt: question,
		});
		if (!messages.length) return;

		let created: CanvasNode;
		if (!toNode) {
			created = createNode(
				canvas,
				{
					text: `\`\`\`Calling AI (${settings.apiModel})...\`\`\``,
					size: { height: placeholderNoteHeight },
				},
				node,
				{
					color: assistantColor,
					chat_role: "assistant",
				},
				options.edgeLabel ?? question
			);
		} else {
			created = toNode;
			created.setText(`\`\`\`Calling AI (${settings.apiModel})...\`\`\``);
		}

		new Notice(
			`Sending ${messages.length} notes with ~${tokenCount} tokens to ${settings.apiModel}`
		);

		try {
			let firstDelta = true;
			const sent = await streamResponse(
				app,
				settings,
				messages,
				(delta: string) => {
					if (!delta) return;

					let newText;
					if (firstDelta) {
						newText = delta;
						firstDelta = false;

						created.moveAndResize({
							height: NOTE_MIN_HEIGHT,
							width: created.width,
							x: created.x,
							y: created.y,
						});
					} else {
						const height = calcHeight({ text: created.text });
						if (height > created.height) {
							created.moveAndResize({
								height: created.height + NOTE_INCR_HEIGHT_STEP,
								width: created.width,
								x: created.x,
								y: created.y,
							});
						}
						newText = created.text + delta;
					}
					created.setText(newText);
				},
				{ skipPreview: options.skipPreview }
			);

			if (!sent) {
				// The user cancelled in the preview: the request never went out.
				if (!toNode) canvas.removeNode(created);
				else created.setText("");
				return;
			}
		} catch (error) {
			new Notice(
				`Error calling OpenRouter: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
			if (!toNode) {
				canvas.removeNode(created);
			}
		}

		await canvas.requestSave();
	};

	return { generateNote, buildMessages };
}

export { NOTE_MAX_WIDTH, emptyNoteHeight };
