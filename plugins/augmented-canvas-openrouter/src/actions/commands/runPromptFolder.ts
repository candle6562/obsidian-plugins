import { App, Notice, TFolder } from "obsidian";
import { calcHeight, createNode } from "src/obsidian/canvas-patches";
import {
	AugmentedCanvasSettings,
	SystemPrompt,
} from "src/settings/AugmentedCanvasSettings";
import { getActiveCanvas } from "src/utils";
import { streamResponse } from "src/llm/pluginApi.ts";
import {
	NOTE_INCR_HEIGHT_STEP,
	NOTE_MIN_HEIGHT,
} from "../canvasNodeMenuActions/noteGenerator";
import { readFolderMarkdownContent } from "src/obsidian/fileUtil";
import { evaluateContextRequest } from "src/privacy/guards.ts";

export const runPromptFolder = async (
	app: App,
	settings: AugmentedCanvasSettings,
	systemPrompt: SystemPrompt,
	folder: TFolder
) => {
	// Folder-wide context is a separate opt-in; without it nothing is read.
	const decision = evaluateContextRequest("folder", {
		allowFolderProcessing: settings.allowFolderProcessing,
		allowVaultWideContext: settings.allowVaultWideContext,
	});
	if (!decision.allowed) {
		new Notice(decision.reason, 8000);
		return;
	}

	const canvas = getActiveCanvas(app);
	if (!canvas) return;

	const NODE_WIDTH = 800;
	const NODE_HEIGHT = 300;
	const text = `\`\`\`Calling AI (${settings.apiModel})...\`\`\``;
	const created = createNode(canvas, {
		pos: {
			// @ts-expect-error
			x: canvas.x - NODE_WIDTH / 2,
			// @ts-expect-error
			y: canvas.y - NODE_HEIGHT / 2,
		},
		size: {
			height: calcHeight({ text }),
			width: NODE_WIDTH,
		},
		text,
		focus: false,
	});

	const folderContentText = await readFolderMarkdownContent(app, folder);

	const messages = [
		{ role: "system" as const, content: systemPrompt.prompt },
		{ role: "user" as const, content: folderContentText },
	];

	let firstDelta = true;
	const sent = await streamResponse(app, settings, messages, (delta?: string) => {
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
	});

	if (!sent) {
		canvas.removeNode(created);
		new Notice("Send cancelled; nothing was read or sent.");
		return;
	}

	canvas.requestSave();
};
