import { App, Menu, Notice, setIcon, setTooltip } from "obsidian";
import { noteGenerator } from "./noteGenerator";
import { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { Canvas, CanvasNode } from "../../obsidian/canvas-internal";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { getActiveCanvas, getActiveCanvasNodes } from "src/utils";
import { AskRefineModal } from "../../modals/AskRefineModal";
import { SocraticLiteModal } from "../../modals/SocraticLiteModal";
import { SocraticSessionModal } from "../../modals/SocraticSessionModal";
import { createFlashcards } from "../canvasNodeContextMenuActions/flashcards";
import { handlePatchNoteMenu } from "../menuPatches/noteMenuPatch";
import {
	advanceSocraticTurn,
	findSocraticHubForNode,
	resumeSocraticSessionFromState,
	spawnSocraticAnswerCard,
	spawnTangentForkCard,
	startSocraticSession,
} from "../socratic/canvasSocratic";
import { isSocraticHubText } from "../../socratic/state.ts";
import { readNodeContent } from "../../obsidian/fileUtil";

const SYSTEM_PROMPT_QUESTIONS = `
You must respond in this JSON format: {
	"questions": Follow up questions the user could ask based on the chat history, must be an array
}
The questions must be asked in the same language the user used, default to English.
`.trim();

export interface AIDropdownHooks {
	onCheckMarginCritic?: (canvas: Canvas, node: CanvasNode) => void;
	onOpenGuide?: () => void;
}

/**
 * Single unified AI dropdown button on the Canvas card toolbar.
 * Houses Ask / Refine AI, Socratic Lite, Full Socratic Tutor, Margin Critic,
 * AI follow-up questions, Flashcards, and Quick Guide cleanly in one menu.
 */
export const addAskAIButton = async (
	app: App,
	settings: AugmentedCanvasSettings,
	menuEl: HTMLElement,
	hooks: AIDropdownHooks = {}
) => {
	const buttonEl_AI = createEl("button", "clickable-icon gpt-menu-item");
	setTooltip(buttonEl_AI, "AI actions (Ask / Refine, Socratic, Critic…)", {
		placement: "top",
	});
	setIcon(buttonEl_AI, "lucide-sparkles");
	menuEl.appendChild(buttonEl_AI);

	buttonEl_AI.addEventListener("click", (ev) => {
		const canvas = getActiveCanvas(app);
		const node = getActiveCanvasNodes(app)?.[0];
		if (!canvas || !node) return;

		const requireKey = () => {
			if (!settings.apiKey?.trim()) {
				new Notice(
					"Please set your OpenRouter API key in the plugin settings"
				);
				return false;
			}
			return true;
		};

		const nodeData: any = node.getData?.() || {};
		const isSocraticCard =
			Boolean(nodeData.socratic_role) || isSocraticHubText(node.text || "");

		const dropdown = new Menu();

		// 1) Fast popup workflows (zero board clutter)
		dropdown.addItem((item) => {
			item.setTitle("Ask / Refine AI (comment or critique)")
				.setIcon("lucide-sparkles")
				.onClick(() => {
					if (!requireKey()) return;
					new AskRefineModal(app, settings, canvas, node, {
						initialMode: "ask",
					}).open();
				});
		});

		dropdown.addItem((item) => {
			item.setTitle("Refine card immediately")
				.setIcon("lucide-wand-2")
				.onClick(() => {
					if (!requireKey()) return;
					new AskRefineModal(app, settings, canvas, node, {
						initialMode: "refine",
						autoRun: true,
					}).open();
				});
		});

		dropdown.addItem((item) => {
			item.setTitle("Socratic Lite (3–5 Q popup check)")
				.setIcon("lucide-zap")
				.onClick(() => {
					if (!requireKey()) return;
					new SocraticLiteModal(app, settings, canvas, node).open();
				});
		});

		dropdown.addSeparator();

		// 2) Full Socratic Tutor (Canvas skill tree)
		if (isSocraticCard) {
			dropdown.addItem((item) => {
				item.setTitle("Socratic Tutor: Spawn answer card")
					.setIcon("lucide-message-square-plus")
					.onClick(() => {
						void spawnSocraticAnswerCard(app, node);
					});
			});
			dropdown.addItem((item) => {
				item.setTitle("Socratic Tutor: Evaluate / next question")
					.setIcon("lucide-graduation-cap")
					.onClick(() => {
						if (!requireKey()) return;
						void advanceSocraticTurn(app, settings, node);
					});
			});
			dropdown.addItem((item) => {
				item.setTitle("Socratic Tutor: Just tell me (once)")
					.setIcon("lucide-lightbulb")
					.onClick(() => {
						if (!requireKey()) return;
						void advanceSocraticTurn(app, settings, node, {
							action: "just-tell-me",
						});
					});
			});
			if (settings.socraticTangentFork) {
				dropdown.addItem((item) => {
					item.setTitle("Socratic Tutor: Explore tangent")
						.setIcon("lucide-git-branch")
						.onClick(() => {
							void spawnTangentForkCard(app, settings, node);
						});
				});
			}
		} else {
			dropdown.addItem((item) => {
				item.setTitle("Socratic Tutor: Start full skill tree")
					.setIcon("lucide-graduation-cap")
					.onClick(async () => {
						if (!requireKey()) return;
						const existing = await findSocraticHubForNode(node);
						if (existing) {
							await advanceSocraticTurn(app, settings, node);
							return;
						}
						const text = (await readNodeContent(node))?.trim() || "";
						const firstLine = text
							.split(/\r?\n/)[0]
							?.replace(/^#+\s*/, "")
							.slice(0, 80);
						new SocraticSessionModal(app, {
							defaultTopic: firstLine,
							onSubmit: (res) => {
								if (res.kind === "start") {
									void startSocraticSession(app, settings, {
										topic: res.topic,
										targetLevel: res.targetLevel,
										seedNode: node,
									});
								} else {
									void resumeSocraticSessionFromState(
										app,
										settings,
										res.stateText
									);
								}
							},
						}).open();
					});
			});
		}

		dropdown.addSeparator();

		// 3) Margin Critic, follow-up questions & flashcards
		if (hooks.onCheckMarginCritic) {
			dropdown.addItem((item) => {
				item.setTitle("Margin Critic: Check this card")
					.setIcon("lucide-eye")
					.onClick(() => {
						if (!requireKey()) return;
						hooks.onCheckMarginCritic?.(canvas, node);
					});
			});
		}

		dropdown.addItem((item) => {
			item.setTitle("AI generated questions")
				.setIcon("lucide-file-question")
				.onClick(() => {
					if (!requireKey()) return;
					void handlePatchNoteMenu(buttonEl_AI, menuEl, {
						app,
						settings,
						canvas: canvas as any,
					});
				});
		});

		dropdown.addItem((item) => {
			item.setTitle("Create flashcards")
				.setIcon("lucide-wallet-cards")
				.onClick(() => {
					if (!requireKey()) return;
					void createFlashcards(app, settings);
				});
		});

		if (hooks.onOpenGuide) {
			dropdown.addSeparator();
			dropdown.addItem((item) => {
				item.setTitle("Quick Guide")
					.setIcon("lucide-help-circle")
					.onClick(() => hooks.onOpenGuide?.());
			});
		}

		const rect = buttonEl_AI.getBoundingClientRect();
		if (rect.width > 0 || rect.height > 0) {
			dropdown.showAtPosition({ x: rect.left, y: rect.bottom + 6 });
		} else {
			dropdown.showAtMouseEvent(ev);
		}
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
	const { messages } = await buildMessages(node, {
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
	setIcon(buttonEl_AskAI, "lucide-rotate-cw");
	menuEl.appendChild(buttonEl_AskAI);

	buttonEl_AskAI.addEventListener("click", () =>
		handleRegenerateResponse(app, settings)
	);
};
