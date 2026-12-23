import {
	CanvasView,
	ItemView,
	Plugin,
	requestUrl,
	TFolder,
	setIcon,
	setTooltip,
} from "obsidian";
import { around } from "monkey-around";
import {
	addAskAIButton,
	addRefineWithAIButton,
	addRegenerateResponse,
	addSocraticLiteButton,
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
import { Notice, Platform, apiVersion } from "obsidian";
import type { InstallResult } from "./updates/updater.ts";
import type { ReviewPlan } from "./updates/release.ts";
import type { TransportRequest, TransportResponse, UpdateTransport } from "./updates/transport.ts";
import { SocraticSessionModal } from "./modals/SocraticSessionModal";
import { ImportConversationModal } from "./modals/ImportConversationModal";
import { QuickGuideModal } from "./modals/QuickGuideModal";
import { RefineCardModal } from "./modals/RefineCardModal";
import { SocraticLiteModal } from "./modals/SocraticLiteModal";
import {
	advanceSocraticTurn,
	answerTangentCard,
	distillBranchToPermanentNote,
	drillMisconceptions,
	exportSocraticStateForNode,
	findSocraticHubForNode,
	resolveMisconceptionCard,
	resumeSocraticSessionFromState,
	spawnConvergingBossNode,
	spawnSocraticAnswerCard,
	spawnTangentForkCard,
	startSocraticSession,
} from "./actions/socratic/canvasSocratic";
import { importConversationToCanvas } from "./actions/importer/importConversation";
import { isSocraticHubText } from "./socratic/state.ts";
import { readNodeContent } from "./obsidian/fileUtil";
import {
	configureCardDecorations,
	installCanvasBadgeSync,
	syncAllOpenCanvasesDecorations,
} from "./canvas/badgeDom";
import type { CardActionId } from "./canvas/cardActions.ts";
import { LiveMarginCriticController } from "./actions/critic/liveMarginCritic";

// @ts-expect-error
import promptsCsvText from "./data/prompts.csv.txt";

function createObsidianUpdateTransport(): UpdateTransport {
	return async (request: TransportRequest): Promise<TransportResponse> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				requestUrl({
					url: request.url,
					method: "GET",
					headers: request.headers,
					throw: false,
				}),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("update request timed out")),
						request.timeoutMs
					);
				}),
			]);
			const bytes = new Uint8Array(response.arrayBuffer);
			if (bytes.byteLength > request.maxBytes) {
				throw new Error("response too large");
			}
			return { status: response.status, headers: response.headers, bytes };
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
}

export default class AugmentedCanvasPlugin extends Plugin {
	triggerByPlugin = false;
	patchSucceed = false;

	settings: AugmentedCanvasSettings;

	// Updates are manual only: these fields are set by a click in the settings
	// tab. Nothing on load, note change or a timer calls the updater.
	updateMessage = "";
	updatePlan: ReviewPlan | null = null;
	updateBusy = false;
	marginCritic!: LiveMarginCriticController;

	async onload() {
		await this.loadSettings();
		this.addSettingTab(new SettingsTab(this.app, this));

		this.marginCritic = new LiveMarginCriticController(
			this,
			() => this.settings
		);
		configureCardDecorations({
			getSettings: () => this.settings,
			onAction: (actionId, node) => this.handleCardAction(actionId, node),
			onOpenGuide: () => this.openQuickGuide(),
		});

		this.app.workspace.onLayoutReady(() => {
			initLogDebug(this.settings);

			this.patchCanvasMenu();
			this.addCommands();
			this.patchNoteContextMenu();
			installCanvasBadgeSync(this);
			this.marginCritic.install();

			if (this.settings.systemPrompts.length === 0) {
				this.fetchSystemPrompts();
			}
		});
	}

	refreshCanvasDecorations(): void {
		syncAllOpenCanvasesDecorations(this);
		this.marginCritic?.refreshAllStatusPills();
	}

	openQuickGuide(): void {
		new QuickGuideModal(this.app).open();
	}

	async handleCardAction(
		actionId: CardActionId,
		node: CanvasNode
	): Promise<void> {
		switch (actionId) {
			case "reply":
				await spawnSocraticAnswerCard(this.app, node);
				return;
			case "evaluate":
				await advanceSocraticTurn(this.app, this.settings, node);
				return;
			case "just-tell-me":
				await advanceSocraticTurn(this.app, this.settings, node, {
					action: "just-tell-me",
				});
				return;
			case "harder":
				await advanceSocraticTurn(this.app, this.settings, node, {
					action: "harder",
				});
				return;
			case "easier":
				await advanceSocraticTurn(this.app, this.settings, node, {
					action: "easier",
				});
				return;
			case "spaced-review":
				await advanceSocraticTurn(this.app, this.settings, node, {
					action: "spaced-review",
				});
				return;
			case "explore-tangent":
				await spawnTangentForkCard(this.app, this.settings, node);
				return;
			case "tangent-ask":
				await answerTangentCard(this.app, this.settings, node);
				return;
			case "drill-misconceptions":
			case "retest-misconception":
				await drillMisconceptions(this.app, this.settings, node);
				return;
			case "resolve-misconception":
				await resolveMisconceptionCard(this.app, node);
				return;
			case "unlock-boss":
				await spawnConvergingBossNode(this.app, this.settings, node);
				return;
			case "distill-branch":
				await distillBranchToPermanentNote(this.app, this.settings, node);
				return;
			case "copy-state":
				await exportSocraticStateForNode(node);
				return;
			case "critic-probe":
				await this.marginCritic.handleProbeSocratically(node);
				return;
			case "critic-explain":
				await this.marginCritic.handleExplainWhy(node);
				return;
			case "critic-dismiss":
				await this.marginCritic.handleDismiss(node);
				return;
		}
	}

	onunload() {
		// Nothing registered outside this.register*; Obsidian cleans those up.
	}

	async getUpdateUpdater() {
		// Loaded only on an explicit macOS action, so non-macOS/mobile never
		// touches Node modules and nothing runs on load.
		const { createUpdater } = await import("./updates/updater.ts");
		const { defaultBackupRoot } = await import("./updates/storage.ts");
		const vaultPath = (this.app.vault.adapter as any).getBasePath?.() || "";
		return createUpdater({
			platform: Platform.isMacOS ? "darwin" : "unsupported",
			installedVersion: this.manifest.version,
			appVersion: apiVersion,
			pluginDir:
				vaultPath + "/.obsidian/plugins/augmented-canvas-openrouter",
			vaultPath,
			backupRoot: vaultPath ? defaultBackupRoot(vaultPath) : undefined,
			transport: createObsidianUpdateTransport(),
		});
	}

	async checkForUpdates(): Promise<void> {
		if (this.updateBusy) return;
		if (!Platform.isMacOS) {
			this.updatePlan = null;
			this.updateMessage =
				"In-app updates are macOS only. Install releases manually; no files were changed.";
			return;
		}
		this.updateBusy = true;
		this.updateMessage = "Checking GitHub Releases (metadata only)…";
		try {
			const result = await (await this.getUpdateUpdater()).check();
			this.updateMessage = result.message;
			this.updatePlan =
				result.kind === "update-available" ? result.plan : null;
		} catch (error) {
			this.updatePlan = null;
			this.updateMessage = `Update check failed: ${
				error instanceof Error ? error.message : String(error)
			}. No files were changed.`;
		} finally {
			this.updateBusy = false;
		}
	}

	async installReviewedUpdate(): Promise<InstallResult> {
		if (this.updateBusy || !this.updatePlan) {
			return { kind: "stopped", message: "No reviewed update to install." };
		}
		this.updateBusy = true;
		try {
			const result = await (await this.getUpdateUpdater()).install(
				this.updatePlan,
				{ approved: true }
			);
			this.updateMessage = result.manualRecovery
				? `${result.message}\n${result.manualRecovery}`
				: result.message;
			if (result.kind === "installed") {
				this.updatePlan = null;
				new Notice(
					"Update installed. Restart Obsidian to activate it."
				);
			} else if (result.reviewAgain) {
				this.updatePlan = null;
			}
			return result;
		} finally {
			this.updateBusy = false;
		}
	}

	cancelReviewedUpdate(): void {
		this.updatePlan = null;
		this.updateMessage =
			"Install cancelled. No installed file was changed.";
	}

	async rollbackUpdate(): Promise<void> {
		if (this.updateBusy) return;
		if (!Platform.isMacOS) {
			this.updateMessage =
				"In-app rollback is macOS only. Restore files manually; no files were changed.";
			return;
		}
		this.updateBusy = true;
		try {
			const result = await (await this.getUpdateUpdater()).rollback();
			this.updateMessage = result.message;
			if (result.kind === "restored") {
				new Notice(
					"Previous plugin files restored. Restart Obsidian to apply."
				);
			}
		} catch (error) {
			this.updateMessage = `Rollback failed: ${
				error instanceof Error ? error.message : String(error)
			}. Your backup is still on disk.`;
		} finally {
			this.updateBusy = false;
		}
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
							addRefineWithAIButton(app, settings, this.menuEl);
							addSocraticLiteButton(app, settings, this.menuEl);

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

							const nodeData: any =
								(selectedNode as unknown as CanvasNode).getData?.() || {};
							const socraticRole = nodeData.socratic_role;

							if (
								socraticRole === "tutor-turn" ||
								socraticRole === "subskill" ||
								socraticRole === "imported-turn"
							) {
								const buttonEl_Reply = createEl(
									"button",
									"clickable-icon gpt-menu-item"
								);
								setTooltip(
									buttonEl_Reply,
									"Socratic: Spawn answer card",
									{ placement: "top" }
								);
								setIcon(
									buttonEl_Reply,
									"lucide-message-square-plus"
								);
								this.menuEl.appendChild(buttonEl_Reply);
								buttonEl_Reply.addEventListener("click", () => {
									const node = Array.from(
										this.canvas.selection
									)?.first() as CanvasNode | undefined;
									if (node) spawnSocraticAnswerCard(app, node);
								});
							}

							const buttonEl_Socratic = createEl(
								"button",
								"clickable-icon gpt-menu-item"
							);
							setTooltip(
								buttonEl_Socratic,
								socraticRole ||
									isSocraticHubText(
										(selectedNode as unknown as CanvasNode).text || ""
									)
									? "Socratic Tutor: Evaluate / next question"
									: "Socratic Tutor: Start or advance",
								{ placement: "top" }
							);
							setIcon(buttonEl_Socratic, "lucide-graduation-cap");
							this.menuEl.appendChild(buttonEl_Socratic);
							buttonEl_Socratic.addEventListener(
								"click",
								async () => {
									const node = Array.from(
										this.canvas.selection
									)?.first() as CanvasNode | undefined;
									if (!node) return;
									const existing =
										await findSocraticHubForNode(node);
									if (existing) {
										await advanceSocraticTurn(
											app,
											settings,
											node
										);
										return;
									}
									const text =
										(await readNodeContent(node))?.trim() ||
										"";
									const firstLine = text
										.split(/\r?\n/)[0]
										?.replace(/^#+\s*/, "")
										.slice(0, 80);
									new SocraticSessionModal(app, {
										defaultTopic: firstLine,
										onSubmit: (res) => {
											if (res.kind === "start") {
												startSocraticSession(
													app,
													settings,
													{
														topic: res.topic,
														targetLevel:
															res.targetLevel,
														seedNode: node,
													}
												);
											} else {
												resumeSocraticSessionFromState(
													app,
													settings,
													res.stateText
												);
											}
										},
									}).open();
								}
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
			this.app.workspace.on("canvas:node-menu", (menu, node) => {
				menu.addSeparator();
				menu.addItem((item) => {
					item.setTitle("Create flashcards")
						.setIcon("lucide-wallet-cards")
						.onClick(() => {
							createFlashcards(this.app, settings);
						});
				});

				const targetNode = node as unknown as CanvasNode | undefined;
				if (!targetNode) return;

				menu.addSeparator();
				menu.addItem((item) => {
					item.setTitle("Refine with AI (in popup)")
						.setIcon("lucide-wand-2")
						.onClick(() => {
							const canvas = getActiveCanvas(this.app);
							if (canvas) {
								new RefineCardModal(
									this.app,
									settings,
									canvas,
									targetNode
								).open();
							}
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Lite: Quick check (in popup)")
						.setIcon("lucide-zap")
						.onClick(() => {
							const canvas = getActiveCanvas(this.app);
							if (canvas) {
								new SocraticLiteModal(
									this.app,
									settings,
									canvas,
									targetNode
								).open();
							}
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Evaluate / next question")
						.setIcon("lucide-graduation-cap")
						.onClick(() => {
							advanceSocraticTurn(this.app, settings, targetNode);
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Spawn answer card")
						.setIcon("lucide-message-square-plus")
						.onClick(() => {
							spawnSocraticAnswerCard(this.app, targetNode);
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Just tell me (once)")
						.setIcon("lucide-lightbulb")
						.onClick(() => {
							advanceSocraticTurn(this.app, settings, targetNode, {
								action: "just-tell-me",
							});
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Harder question")
						.setIcon("lucide-trending-up")
						.onClick(() => {
							advanceSocraticTurn(this.app, settings, targetNode, {
								action: "harder",
							});
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Easier question")
						.setIcon("lucide-trending-down")
						.onClick(() => {
							advanceSocraticTurn(this.app, settings, targetNode, {
								action: "easier",
							});
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Spaced review")
						.setIcon("lucide-repeat")
						.onClick(() => {
							advanceSocraticTurn(this.app, settings, targetNode, {
								action: "spaced-review",
							});
						});
				});
				menu.addItem((item) => {
					item.setTitle("Socratic Tutor: Copy saved state")
						.setIcon("lucide-copy")
						.onClick(() => {
							exportSocraticStateForNode(targetNode);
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

		this.addCommand({
			id: "socratic-tutor-start",
			name: "Socratic Tutor: Start or resume session",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);
				const canvas = getActiveCanvas(app);
				const selected =
					canvas?.selection?.size === 1
						? (Array.from(canvas.selection)[0] as CanvasNode)
						: undefined;
				const defaultTopic = selected?.text
					? selected.text
							.trim()
							.split(/\r?\n/)[0]
							?.replace(/^#+\s*/, "")
							.slice(0, 80)
					: "";
				new SocraticSessionModal(app, {
					defaultTopic,
					onSubmit: (res) => {
						if (res.kind === "start") {
							startSocraticSession(app, this.settings, {
								topic: res.topic,
								targetLevel: res.targetLevel,
								seedNode: selected,
							});
						} else {
							resumeSocraticSessionFromState(
								app,
								this.settings,
								res.stateText
							);
						}
					},
				}).open();
			},
		});

		this.addCommand({
			id: "socratic-tutor-advance",
			name: "Socratic Tutor: Evaluate / advance selected card",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				advanceSocraticTurn(app, this.settings, node);
			},
		});

		this.addCommand({
			id: "socratic-tutor-reply-card",
			name: "Socratic Tutor: Spawn answer card below selected card",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				spawnSocraticAnswerCard(app, node);
			},
		});

		this.addCommand({
			id: "socratic-tutor-just-tell-me",
			name: "Socratic Tutor: Just tell me (override once)",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				advanceSocraticTurn(app, this.settings, node, {
					action: "just-tell-me",
				});
			},
		});

		this.addCommand({
			id: "socratic-tutor-spaced-review",
			name: "Socratic Tutor: Spaced review question",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				advanceSocraticTurn(app, this.settings, node, {
					action: "spaced-review",
				});
			},
		});

		this.addCommand({
			id: "socratic-tutor-export-state",
			name: "Socratic Tutor: Export saved state",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				exportSocraticStateForNode(node);
			},
		});

		this.addCommand({
			id: "import-conversation-to-canvas",
			name: "Import conversation to Canvas tree",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);
				new ImportConversationModal(app, (input) => {
					importConversationToCanvas(app, this.settings, input);
				}).open();
			},
		});

		this.addCommand({
			id: "socratic-tutor-explore-tangent",
			name: "Socratic Tutor: Explore tangent (non-Socratic fork)",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				spawnTangentForkCard(app, this.settings, node);
			},
		});

		this.addCommand({
			id: "socratic-tutor-drill-misconceptions",
			name: "Socratic Tutor: Drill open misconceptions",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				drillMisconceptions(app, this.settings, node);
			},
		});

		this.addCommand({
			id: "socratic-tutor-boss-node",
			name: "Socratic Tutor: Spawn converging Final Assessment Boss Node",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				spawnConvergingBossNode(app, this.settings, node);
			},
		});

		this.addCommand({
			id: "socratic-tutor-distill-branch",
			name: "Socratic Tutor: Distill branch to permanent vault note",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				distillBranchToPermanentNote(app, this.settings, node);
			},
		});

		this.addCommand({
			id: "margin-critic-toggle",
			name: "Margin Critic: Toggle live commentary on this canvas",
			checkCallback: (checking: boolean) => {
				if (checking) return !!getActiveCanvas(app);
				this.marginCritic.toggleForActiveCanvas();
			},
		});

		this.addCommand({
			id: "margin-critic-check-card",
			name: "Margin Critic: Check selected card now",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				this.marginCritic.evaluateNode(canvas!, node, { manual: true });
			},
		});

		this.addCommand({
			id: "refine-card-with-ai",
			name: "Refine selected card with AI (interactive popup)",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				new RefineCardModal(app, this.settings, canvas!, node).open();
			},
		});

		this.addCommand({
			id: "socratic-lite-check",
			name: "Socratic Lite: Quick comprehension check on selected card (popup)",
			checkCallback: (checking: boolean) => {
				const canvas = getActiveCanvas(app);
				if (checking) return !!canvas && canvas.selection?.size === 1;
				const node = Array.from(canvas!.selection)[0] as CanvasNode;
				new SocraticLiteModal(app, this.settings, canvas!, node).open();
			},
		});

		this.addCommand({
			id: "open-quick-guide",
			name: "Open Quick Guide (Socratic Tutor, Importer & Margin Critic)",
			callback: () => {
				this.openQuickGuide();
			},
		});
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}
