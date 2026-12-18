import { App, ItemView, Notice, Platform } from "obsidian";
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
import { deviceState } from "../../codex/device.ts";
import {
	askCodexWithPreview,
	codexPreviewForModal,
} from "../../codex/ask.ts";
import {
	homeDir,
	makeTempCwd,
	nodePlatform,
	probeExecutablePath,
	removeTempCwd,
	spawnCodex,
} from "../../codex/runtime.ts";
import { resolveCodexExecutable } from "../../codex/policy.ts";
import { confirmPreview, notifyError } from "../../modals/PreviewModal.ts";

/** Active Codex runs, so plugin unload can cancel and discard them. */
const activeCodexRuns = new Set<AbortController>();

export function cancelActiveCodexRuns(): void {
	for (const controller of Array.from(activeCodexRuns)) {
		try {
			controller.abort();
		} catch {
			// already done
		}
	}
	activeCodexRuns.clear();
}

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
	const isCodexProvider = () => deviceState.get().provider === "codex";

	const canCallAI = () => {
		if (isCodexProvider()) {
			// Codex uses the local ChatGPT login: no OpenRouter key is needed and
			// nothing falls back to OpenRouter.
			return true;
		}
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

	const generateNote = async (question?: string) => {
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

		const { messages, tokenCount, truncated } = await buildMessages(node, {
			prompt: question,
		});
		if (!messages.length) return;

		if (isCodexProvider()) {
			// Reviewed preview first, then one isolated one-shot run. No placeholder
			// card is created before Send: Cancel leaves the canvas untouched.
			const controller = new AbortController();
			activeCodexRuns.add(controller);
			const state = deviceState.get();
			const vaultPath = String((app.vault.adapter as any)?.basePath || "");
			const home = homeDir();
			const resolveExecutable = () =>
				resolveCodexExecutable({
					home,
					vaultPath,
					probe: probeExecutablePath,
				});
			try {
				const outcome = await askCodexWithPreview(
					{
						platform: nodePlatform(),
						isMobile: Platform.isMobile === true,
						vaultPath,
						home,
						deviceState: state,
						resolveExecutable,
						makeTempCwd,
						removeTempCwd,
						spawn: spawnCodex,
						confirm: (codexPreview) => confirmPreview(app, codexPreviewForModal(codexPreview)),
						insertAnswer: (text: string) => {
							const created = createNode(
								canvas,
								{
									text,
									size: { height: calcHeight({ text }) },
								},
								node,
								{
									color: assistantColor,
									chat_role: "assistant",
								},
								question
							);
							void created;
						},
						notify: (message: string) => new Notice(message, 8000),
						signal: controller.signal,
					},
					messages,
					{ truncated }
				);
				if (outcome.status !== "sent") logDebug("Codex run did not insert a card", outcome.status);
			} catch (error) {
				notifyError(error);
			} finally {
				activeCodexRuns.delete(controller);
			}
			await canvas.requestSave();
			return;
		}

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
				question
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
				}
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
