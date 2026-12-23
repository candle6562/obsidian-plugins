import { App, Notice, setIcon, setTooltip } from "obsidian";
import { noteGenerator } from "./noteGenerator";
import { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { CanvasNode } from "../../obsidian/canvas-internal";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { getActiveCanvas, getActiveCanvasNodes } from "src/utils";
import { AskAICommentModal } from "../../modals/AskAICommentModal";
import { RefineCardModal } from "../../modals/RefineCardModal";
import { SocraticLiteModal } from "../../modals/SocraticLiteModal";

const SYSTEM_PROMPT_QUESTIONS = `
You must respond in this JSON format: {
	"questions": Follow up questions the user could ask based on the chat history, must be an array
}
The questions must be asked in the same language the user used, default to English.
`.trim();

export const addAskAIButton = async (
	app: App,
	settings: AugmentedCanvasSettings,
	menuEl: HTMLElement
) => {
	const buttonEl_AskAI = createEl("button", "clickable-icon gpt-menu-item");
	setTooltip(buttonEl_AskAI, "Ask AI (comment or succinct critique)", {
		placement: "top",
	});
	setIcon(buttonEl_AskAI, "lucide-sparkles");
	menuEl.appendChild(buttonEl_AskAI);

	buttonEl_AskAI.addEventListener("click", async () => {
		const canvas = getActiveCanvas(app);
		const nodes = getActiveCanvasNodes(app);
		const selectedNode = nodes?.[0];
		if (!canvas || !selectedNode) return;
		if (!settings.apiKey?.trim()) {
			new Notice("Please set your OpenRouter API key in the plugin settings");
			return;
		}

		await canvas.requestSave();
		const { buildMessages, generateNote } = noteGenerator(
			app,
			settings,
			selectedNode
		);
		const baseBuilt = await buildMessages(selectedNode);

		new AskAICommentModal(app, {
			settings,
			buildOutgoingMessages: (prompt) => [
				...baseBuilt.messages,
				{ role: "user", content: prompt },
			],
			onConfirm: async (result) => {
				// Preview was already shown inline inside AskAICommentModal.
				await generateNote(result.prompt, {
					edgeLabel: result.edgeLabel,
					skipPreview: true,
				});
			},
		}).open();
	});
};

export const addRefineWithAIButton = (
	app: App,
	settings: AugmentedCanvasSettings,
	menuEl: HTMLElement
) => {
	const btn = createEl("button", "clickable-icon gpt-menu-item");
	setTooltip(btn, "Refine with AI (edit & iterate in popup)", {
		placement: "top",
	});
	setIcon(btn, "lucide-wand-2");
	menuEl.appendChild(btn);

	btn.addEventListener("click", () => {
		const canvas = getActiveCanvas(app);
		const node = getActiveCanvasNodes(app)?.[0];
		if (!canvas || !node) return;
		if (!settings.apiKey?.trim()) {
			new Notice("Please set your OpenRouter API key in the plugin settings");
			return;
		}
		new RefineCardModal(app, settings, canvas, node).open();
	});
};

export const addSocraticLiteButton = (
	app: App,
	settings: AugmentedCanvasSettings,
	menuEl: HTMLElement
) => {
	const btn = createEl("button", "clickable-icon gpt-menu-item");
	setTooltip(btn, "Socratic Lite (quick 3–5 Q check in popup)", {
		placement: "top",
	});
	setIcon(btn, "lucide-zap");
	menuEl.appendChild(btn);

	btn.addEventListener("click", () => {
		const canvas = getActiveCanvas(app);
		const node = getActiveCanvasNodes(app)?.[0];
		if (!canvas || !node) return;
		if (!settings.apiKey?.trim()) {
			new Notice("Please set your OpenRouter API key in the plugin settings");
			return;
		}
		new SocraticLiteModal(app, settings, canvas, node).open();
	});
};

export const handleCallGPT_Question = async (
	app: App,
	settings: AugmentedCanvasSettings,
	node: CanvasNode,
	question: string
) => {
	if (node.unknownData.type === "group") {
		return;
	}

	const { generateNote } = noteGenerator(app, settings);
	await generateNote(question);
};

export const handleCallGPT_Questions = async (
	app: App,
	settings: AugmentedCanvasSettings,
	node: CanvasNode
) => {
	const { buildMessages } = noteGenerator(app, settings);
	const { messages, tokenCount } = await buildMessages(node, {
		systemPrompt: SYSTEM_PROMPT_QUESTIONS,
	});
	if (messages.length <= 1) return;

	const gptResponse = await sendNonStreaming(app, settings, messages, {
		isJSON: true,
	});

	return gptResponse.json.questions;
};

const handleRegenerateResponse = async (
	app: App,
	settings: AugmentedCanvasSettings
) => {
	const activeNode = getActiveCanvasNodes(app)![0];

	// const canvas = getActiveCanvas(app);

	// // @ts-expect-error
	// const toNode = activeNode.to.node;

	// console.log({ toNode });

	// canvas!.removeNode(toNode);
	// canvas?.requestSave();

	const { generateNote } = noteGenerator(
		app,
		settings,
		// @ts-expect-error
		activeNode.from.node,
		// @ts-expect-error
		activeNode.to.node
	);

	await generateNote();
};

export const addRegenerateResponse = async (
	app: App,
	settings: AugmentedCanvasSettings,
	menuEl: HTMLElement
) => {
	const buttonEl_AskAI = createEl("button", "clickable-icon gpt-menu-item");
	setTooltip(buttonEl_AskAI, "Regenerate response", {
		placement: "top",
	});
	// TODO
	setIcon(buttonEl_AskAI, "lucide-rotate-cw");
	menuEl.appendChild(buttonEl_AskAI);

	buttonEl_AskAI.addEventListener("click", () =>
		handleRegenerateResponse(app, settings)
	);
};
