import {
	CanvasView,
	ItemView,
	Plugin,
	TFolder,
	setIcon,
	setTooltip,
} from "obsidian";
import { around } from "monkey-around";
import {
	addAskAIButton,
	addRegenerateResponse,
	handleCallGPT_Question,
} from "./actions/canvasNodeMenuActions/advancedCanvas";
import {
	AugmentedCanvasSettings,
	SystemPrompt,
	resolveSettings,
} from "./settings/AugmentedCanvasSettings";
import SettingsTab from "./settings/SettingsTab";
import { CustomQuestionModal } from "./modals/CustomQuestionModal";
import { CanvasNode } from "./obsidian/canvas-internal";
import { handlePatchNoteMenu } from "./actions/menuPatches/noteMenuPatch";
import { getActiveCanvas } from "./utils";
import SystemPromptsModal from "./modals/SystemPromptsModal";
import { createFlashcards } from "./actions/canvasNodeContextMenuActions/flashcards";
import { parseCsv } from "./utils/csvUtils";
import { handleAddRelevantQuestions } from "./actions/commands/relevantQuestions";
import { initLogDebug } from "./logDebug";
import FolderSuggestModal from "./modals/FolderSuggestModal";
import { insertSystemPrompt } from "./actions/commands/insertSystemPrompt";
import { runPromptFolder } from "./actions/commands/runPromptFolder";
import { cancelActiveCodexRuns } from "./actions/canvasNodeMenuActions/noteGenerator";

// @ts-expect-error
import promptsCsvText from "./data/prompts.csv.txt";

export default class AugmentedCanvasPlugin extends Plugin {
	triggerByPlugin = false;
	patchSucceed = false;

	settings: AugmentedCanvasSettings;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new SettingsTab(this.app, this));

		this.app.workspace.onLayoutReady(() => {
			initLogDebug(this.settings);

			this.patchCanvasMenu();
			this.addCommands();
			this.patchNoteContextMenu();

			if (this.settings.systemPrompts.length === 0) {
				this.fetchSystemPrompts();
			}
		});
	}

	onunload() {
		// Stop any in-flight Codex run: the child is killed and its output dropped.
		cancelActiveCodexRuns();
	}

	async loadSettings() {
		this.settings = resolveSettings(await this.loadData());
		initLogDebug(this.settings);
	}

	patchCanvasMenu() {
		const app = this.app;
		const settings = this.settings;

		const patchMenu = () => {
			const canvasView = this.app.workspace
				.getLeavesOfType("canvas")
				.first()?.view;
			if (!canvasView) return false;

			const menu = (canvasView as CanvasView)?.canvas?.menu;
			if (!menu) return false;

			const selection = menu.selection;
			if (!selection) return false;

			const menuUninstaller = around(menu.constructor.prototype, {
				render: (next: any) =>
					function (...args: any[]) {
						const result = next.call(this, ...args);

						// * If multi selection
						const maybeCanvasView =
							app.workspace.getActiveViewOfType(
								ItemView
							) as CanvasView | null;
						if (
							!maybeCanvasView ||
							maybeCanvasView.canvas?.selection?.size !== 1
						)
							return result;

						if (this.menuEl.querySelector(".gpt-menu-item"))
							return result;

						// * If Edge
						const selectedNode = Array.from(
							maybeCanvasView.canvas?.selection
						)[0];
						if (
							// @ts-expect-error
							selectedNode.from
						) {
							if (!selectedNode.unknownData.isGenerated) return;
							addRegenerateResponse(app, settings, this.menuEl);
						} else {
							// Explicitly selected node: the only context the send path reads.
							addAskAIButton(app, settings, this.menuEl);

							const buttonEl_AskQuestion = createEl(
								"button",
								"clickable-icon gpt-menu-item"
							);
							setTooltip(
								buttonEl_AskQuestion,
								"Ask question with AI",
								{ placement: "top" }
							);
							setIcon(buttonEl_AskQuestion, "lucide-help-circle");
							this.menuEl.appendChild(buttonEl_AskQuestion);
							buttonEl_AskQuestion.addEventListener(
								"click",
								() => {
									new CustomQuestionModal(
										app,
										(question2: string) => {
											handleCallGPT_Question(
												app,
												settings,
												<CanvasNode>(
													Array.from(
														this.canvas.selection
													)?.first()!
												),
												question2
											);
										}
									).open();
								}
							);

							const buttonEl_AIQuestions = createEl(
								"button",
								"clickable-icon gpt-menu-item"
							);
							setTooltip(
								buttonEl_AIQuestions,
								"AI generated questions",
								{ placement: "top" }
							);
							setIcon(
								buttonEl_AIQuestions,
								"lucide-file-question"
							);
							this.menuEl.appendChild(buttonEl_AIQuestions);
							buttonEl_AIQuestions.addEventListener("click", () =>
								handlePatchNoteMenu(
									buttonEl_AIQuestions,
									this.menuEl,
									{
										app,
										settings,
										canvas: this.canvas,
									}
								)
							);
						}
						return result;
					},
			});

			this.register(menuUninstaller);
			this.app.workspace.trigger("collapse-node:patched-canvas");

			return true;
		};

		this.app.workspace.onLayoutReady(() => {
			if (!patchMenu()) {
				const evt = this.app.workspace.on("layout-change", () => {
					patchMenu() && this.app.workspace.offref(evt);
				});
				this.registerEvent(evt);
			}
		});
	}

	async fetchSystemPrompts() {
		const parsedCsv = parseCsv(promptsCsvText);

		const systemPrompts: SystemPrompt[] = parsedCsv
			.slice(1)
			.map((value: string[], index: number) => ({
				id: index,
				act: value[0],
				prompt: value[1],
			}));

		this.settings.systemPrompts = systemPrompts;
		this.saveSettings();
	}

	patchNoteContextMenu() {
		const settings = this.settings;
		this.registerEvent(
			this.app.workspace.on("canvas:node-menu", (menu) => {
				menu.addSeparator();
				menu.addItem((item) => {
					item.setTitle("Create flashcards")
						.setIcon("lucide-wallet-cards")
						.onClick(() => {
							createFlashcards(this.app, settings);
						});
				});
			})
		);
	}

	addCommands() {
		const app = this.app;

		this.addCommand({
			id: "run-prompt-folder",
			name: "Run a system prompt on a folder",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);

				new SystemPromptsModal(
					app,
					this.settings,
					(systemPrompt: SystemPrompt) => {
						new FolderSuggestModal(app, (folder: TFolder) => {
							runPromptFolder(
								app,
								this.settings,
								systemPrompt,
								folder
							);
						}).open();
					}
				).open();
			},
		});

		this.addCommand({
			id: "insert-system-prompt",
			name: "Insert system prompt",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);

				new SystemPromptsModal(
					app,
					this.settings,
					(systemPrompt: SystemPrompt) =>
						insertSystemPrompt(app, systemPrompt)
				).open();
			},
		});

		this.addCommand({
			id: "insert-relevant-questions",
			name: "Insert relevant questions",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);
				handleAddRelevantQuestions(app, this.settings);
			},
		});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
