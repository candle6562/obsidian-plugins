import {
	App,
	ButtonComponent,
	Notice,
	Platform,
	PluginSettingTab,
	Setting,
	TextAreaComponent,
	TextComponent,
} from "obsidian";
import AugmentedCanvasPlugin from "./../AugmentedCanvasPlugin";
import { SystemPrompt } from "./AugmentedCanvasSettings";
import { initLogDebug } from "src/logDebug";
import { maskApiKey } from "src/privacy/redact.ts";
import { MODEL_PRESETS } from "src/llm/models.ts";

const SPENDING_ADVICE =
	"OpenRouter charges per token against your account credit. Set a spending cap and key limit in the OpenRouter dashboard before use; this plugin shows an estimate before every send and never sends without your confirmation while preview is on.";

export class SettingsTab extends PluginSettingTab {
	plugin: AugmentedCanvasPlugin;

	constructor(app: App, plugin: AugmentedCanvasPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Connection" });

		new Setting(containerEl)
			.setName("API base URL")
			.setDesc(
				"OpenAI-compatible endpoint. Defaults to OpenRouter; set a localhost URL for Ollama. External endpoints must use HTTPS."
			)
			.addText((text: TextComponent) => {
				text.inputEl.style.width = "320px";
				text.setPlaceholder("https://openrouter.ai/api/v1")
					.setValue(this.plugin.settings.baseUrl)
					.onChange(async (value) => {
						this.plugin.settings.baseUrl = value.trim();
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("OpenRouter API key")
			.setDesc(
				`Stored locally in this plugin's data.json as plain text. Current key: ${maskApiKey(
					this.plugin.settings.apiKey
				)}`
			)
			.addText((text: TextComponent) => {
				text.inputEl.type = "password";
				text.setPlaceholder("sk-or-v1-…")
					.setValue(this.plugin.settings.apiKey)
					.onChange(async (value) => {
						this.plugin.settings.apiKey = value.trim();
						await this.plugin.saveSettings();
						this.display();
					});
			});

		containerEl.createEl("p", {
			cls: "augmented-canvas-spending-advice",
			text: SPENDING_ADVICE,
		});

		new Setting(containerEl)
			.setName("Model")
			.setDesc(
				"Free-text model id. Pick a preset or type any OpenRouter model id."
			)
			.addText((text: TextComponent) => {
				text.setPlaceholder("openrouter/auto")
					.setValue(this.plugin.settings.apiModel)
					.onChange(async (value) => {
						this.plugin.settings.apiModel = value.trim();
						await this.plugin.saveSettings();
					});
			})
			.addDropdown((dropdown) => {
				MODEL_PRESETS.forEach((preset) => {
					dropdown.addOption(preset.id, preset.id);
				});
				dropdown.setValue(this.plugin.settings.apiModel);
				dropdown.onChange(async (value) => {
					this.plugin.settings.apiModel = value;
					await this.plugin.saveSettings();
					this.display();
				});
			});

		containerEl.createEl("h2", { text: "Privacy" });

		new Setting(containerEl)
			.setName("Preview before sending")
			.setDesc(
				"Show the exact outgoing messages and a conservative token estimate, with Send and Cancel, before every request."
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.previewContext)
					.onChange(async (value) => {
						this.plugin.settings.previewContext = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Require zero data retention (ZDR)")
			.setDesc(
				"Send provider.data_collection=deny and provider.zdr=true to OpenRouter so prompts are not trained on or retained. Local gateways ignore this."
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.requireZdr)
					.onChange(async (value) => {
						this.plugin.settings.requireZdr = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Allow folder processing")
			.setDesc(
				"When off, 'Run a system prompt on a folder' refuses to read the folder."
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.allowFolderProcessing)
					.onChange(async (value) => {
						this.plugin.settings.allowFolderProcessing = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Allow vault-wide context")
			.setDesc(
				"When off, commands that read unrelated or recently modified notes refuse to run."
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.allowVaultWideContext)
					.onChange(async (value) => {
						this.plugin.settings.allowVaultWideContext = value;
						await this.plugin.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName("Debug logging")
			.setDesc(
				"Off by default. When on, logs are redacted: no API key and no full note text."
			)
			.addToggle((toggle) => {
				toggle
					.setValue(this.plugin.settings.debugLogging)
					.onChange(async (value) => {
						this.plugin.settings.debugLogging = value;
						await this.plugin.saveSettings();
						initLogDebug(this.plugin.settings);
					});
			});

		containerEl.createEl("h2", { text: "Prompts" });

		new Setting(containerEl)
			.setName("Default system prompt")
			.setDesc(
				`The system prompt sent with each request. Override per canvas by starting a note with 'SYSTEM PROMPT'.`
			)
			.addTextArea((component) => {
				component.inputEl.rows = 6;
				component.inputEl.addClass("augmented-canvas-settings-prompt");
				component.setValue(this.plugin.settings.systemPrompt);
				component.onChange(async (value) => {
					this.plugin.settings.systemPrompt = value;
					await this.plugin.saveSettings();
				});
			});

		this.displaySystemPromptsSettings(containerEl);

		new Setting(containerEl)
			.setName("Flashcards system prompt")
			.setDesc("The system prompt used to generate the flashcards file.")
			.addTextArea((component) => {
				component.inputEl.rows = 6;
				component.inputEl.addClass("augmented-canvas-settings-prompt");
				component.setValue(this.plugin.settings.flashcardsSystemPrompt);
				component.onChange(async (value) => {
					this.plugin.settings.flashcardsSystemPrompt = value;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Relevant questions system prompt")
			.setDesc(
				`The system prompt used by the "Insert relevant questions" command.`
			)
			.addTextArea((component) => {
				component.inputEl.rows = 6;
				component.inputEl.addClass("augmented-canvas-settings-prompt");
				component.setValue(
					this.plugin.settings.relevantQuestionsSystemPrompt
				);
				component.onChange(async (value) => {
					this.plugin.settings.relevantQuestionsSystemPrompt = value;
					await this.plugin.saveSettings();
				});
			});

		containerEl.createEl("h2", { text: "Limits" });

		new Setting(containerEl)
			.setName("Insert relevant questions files count")
			.setDesc(
				'The number of files that are taken into account by the "Insert relevant questions" command.'
			)
			.addText((text) =>
				text
					.setValue(
						this.plugin.settings.insertRelevantQuestionsFilesCount.toString()
					)
					.onChange(async (value) => {
						const parsed = parseInt(value);
						if (!isNaN(parsed)) {
							this.plugin.settings.insertRelevantQuestionsFilesCount =
								parsed;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Max input tokens")
			.setDesc(
				"The maximum number of tokens to send (within the model limit). 0 means as many as possible."
			)
			.addText((text) =>
				text
					.setValue(this.plugin.settings.maxInputTokens.toString())
					.onChange(async (value) => {
						const parsed = parseInt(value);
						if (!isNaN(parsed)) {
							this.plugin.settings.maxInputTokens = parsed;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Max response tokens")
			.setDesc(
				"The maximum number of tokens to return from the API. 0 means no limit."
			)
			.addText((text) =>
				text
					.setValue(this.plugin.settings.maxResponseTokens.toString())
					.onChange(async (value) => {
						const parsed = parseInt(value);
						if (!isNaN(parsed)) {
							this.plugin.settings.maxResponseTokens = parsed;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Max depth")
			.setDesc(
				"The maximum depth of ancestor notes to include. 0 means no limit."
			)
			.addText((text) =>
				text
					.setValue(this.plugin.settings.maxDepth.toString())
					.onChange(async (value) => {
						const parsed = parseInt(value);
						if (!isNaN(parsed)) {
							this.plugin.settings.maxDepth = parsed;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Temperature")
			.setDesc("Sampling temperature (0-2). 0 means no randomness.")
			.addText((text) =>
				text
					.setValue(this.plugin.settings.temperature.toString())
					.onChange(async (value) => {
						const parsed = parseFloat(value);
						if (!isNaN(parsed) && parsed >= 0 && parsed <= 2) {
							this.plugin.settings.temperature = parsed;
							await this.plugin.saveSettings();
						}
					})
			);

		this.displaySocraticAndCriticSettings(containerEl);
		this.displayUpdatesSettings(containerEl);
	}

	displaySocraticAndCriticSettings(containerEl: HTMLElement): void {
		containerEl.createEl("h2", { text: "Socratic Tutor & Canvas Cards" });

		new Setting(containerEl)
			.setName("Quick Guide")
			.setDesc(
				"Open the built-in cheat sheet for the Socratic Tutor, Conversation Importer, Live Margin Critic, and mastery badge colors."
			)
			.addButton((btn) =>
				btn.setButtonText("Open Quick Guide").onClick(() => {
					this.plugin.openQuickGuide();
				})
			);

		new Setting(containerEl)
			.setName('Show "? Guide" button on Canvas')
			.setDesc(
				'Display a compact "? Guide" button in the top-right corner of open canvases for quick reference.'
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showCanvasHelpButton)
					.onChange(async (value) => {
						this.plugin.settings.showCanvasHelpButton = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Top-right card status badges")
			.setDesc(
				"Display compact pill labels in the top-right corner of Socratic, imported, and Margin Critic cards (stored in canvas metadata without modifying your note text)."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showCardBadges)
					.onChange(async (value) => {
						this.plugin.settings.showCardBadges = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Always-visible card action buttons")
			.setDesc(
				"Show quick action buttons (Reply, Evaluate, Tangent, Distill, Dismiss, etc.) directly along the bottom of Socratic and Margin Critic cards."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showCardActionButtons)
					.onChange(async (value) => {
						this.plugin.settings.showCardActionButtons = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Default Socratic mastery target")
			.setDesc(
				"4/5 = independent application; 5/5 = full mastery (edge cases + able to teach)."
			)
			.addDropdown((dd) =>
				dd
					.addOption("4", "4/5 — Independent (default)")
					.addOption("5", "5/5 — Full mastery")
					.setValue(String(this.plugin.settings.socraticDefaultTargetLevel))
					.onChange(async (value) => {
						this.plugin.settings.socraticDefaultTargetLevel =
							value === "5" ? 5 : 4;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Ask / Refine AI default prompt (when comment left blank)")
			.setDesc(
				"Used when you open Ask / Refine AI and hit Run without typing a custom comment."
			)
			.addTextArea((ta) => {
				ta.inputEl.rows = 3;
				ta.inputEl.addClass("augmented-canvas-settings-prompt");
				ta.setValue(this.plugin.settings.askAiDefaultPrompt);
				ta.onChange(async (value) => {
					this.plugin.settings.askAiDefaultPrompt = value;
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName("Auto-run Ask / Refine AI immediately on open")
			.setDesc(
				"Off by default so you can add a comment first. Turn on to run your default prompt immediately as soon as the popup opens."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.askRefineAutoRun)
					.onChange(async (value) => {
						this.plugin.settings.askRefineAutoRun = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Socratic Lite question count")
			.setDesc(
				"How many questions Socratic Lite asks in the popup comprehension check (3–5)."
			)
			.addDropdown((dd) =>
				dd
					.addOption("3", "3 questions (fastest)")
					.addOption("4", "4 questions (default)")
					.addOption("5", "5 questions (thorough)")
					.setValue(String(this.plugin.settings.socraticLiteQuestionCount))
					.onChange(async (value) => {
						const num = parseInt(value, 10);
						if (num >= 3 && num <= 5) {
							this.plugin.settings.socraticLiteQuestionCount = num;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Run Refine with AI & Socratic Lite immediately without extra preview popup")
			.setDesc(
				"On by default so clicking Refine with AI or answering in Socratic Lite flows cleanly in one popup. Turn off to confirm every turn in a separate preview modal."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.skipPreviewForInteractiveModals)
					.onChange(async (value) => {
						this.plugin.settings.skipPreviewForInteractiveModals = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Mastery Heatmap colors (0–5)")
			.setDesc(
				"Color-code Socratic subskill branch cards by mastery level (neutral → red → orange → yellow → cyan → green) so zooming out reveals weak vs. fluent branches."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.socraticMasteryHeatmap)
					.onChange(async (value) => {
						this.plugin.settings.socraticMasteryHeatmap = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Red Misconception side-nodes")
			.setDesc(
				"Automatically fork a red callout card to the right whenever the tutor spots a misconception, with one-click Re-test and Resolved buttons."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.socraticMisconceptionNodes)
					.onChange(async (value) => {
						this.plugin.settings.socraticMisconceptionNodes = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Tangent Fork (non-Socratic side exploration)")
			.setDesc(
				"Allow forking a dashed blue side-branch for direct Q&A curiosities without breaking Socratic flow or mastery scoring."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.socraticTangentFork)
					.onChange(async (value) => {
						this.plugin.settings.socraticTangentFork = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Converging Boss Node Final Assessment")
			.setDesc(
				"Unlock a converging Final Exam card wired from every subskill branch once all subskills reach target mastery."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.socraticBossNode)
					.onChange(async (value) => {
						this.plugin.settings.socraticBossNode = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Distill Branch → Permanent Vault Note")
			.setDesc(
				"Show a button on subskill branches to synthesize Q&A cards into a clean permanent Markdown note in your vault."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.socraticDistillToNote)
					.onChange(async (value) => {
						this.plugin.settings.socraticDistillToNote = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Distilled notes folder")
			.setDesc("Vault folder where distilled permanent notes are saved.")
			.addText((text) =>
				text
					.setPlaceholder("Socratic Notes")
					.setValue(this.plugin.settings.distillFolder)
					.onChange(async (value) => {
						this.plugin.settings.distillFolder = value.trim() || "Socratic Notes";
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h2", { text: "Live Margin Critic (Card Triggers)" });

		new Setting(containerEl)
			.setName("Enable Live Margin Critic by default")
			.setDesc(
				"Off by default. When enabled (globally or per-canvas via Command Palette), automatically reviews newly finished cards after blur + debounce and speaks up only when it disagrees or spots a deeper angle."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.marginCriticEnabled)
					.onChange(async (value) => {
						this.plugin.settings.marginCriticEnabled = value;
						await this.plugin.saveSettings();
						this.plugin.refreshCanvasDecorations();
					})
			);

		new Setting(containerEl)
			.setName("Margin Critic intervention mode")
			.setDesc(
				"Control when the critic attaches a margin commentary card beside a note."
			)
			.addDropdown((dd) =>
				dd
					.addOption("disagree-only", "Disagree only (factual flaws & contradictions)")
					.addOption(
						"disagree-or-deepen",
						"Disagree or deepen (flaws + high-value edge cases)"
					)
					.addOption("always-comment", "Always comment (critique or next question)")
					.setValue(this.plugin.settings.marginCriticMode)
					.onChange(async (value) => {
						if (
							value === "disagree-only" ||
							value === "disagree-or-deepen" ||
							value === "always-comment"
						) {
							this.plugin.settings.marginCriticMode = value;
							await this.plugin.saveSettings();
							this.plugin.refreshCanvasDecorations();
						}
					})
			);

		new Setting(containerEl)
			.setName("Trigger debounce (ms)")
			.setDesc(
				"How long to wait after you finish editing a card before running Margin Critic (500–30000 ms)."
			)
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.marginCriticDebounceMs))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!Number.isNaN(parsed)) {
							this.plugin.settings.marginCriticDebounceMs = Math.max(
								500,
								Math.min(30000, parsed)
							);
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Minimum note length (characters)")
			.setDesc(
				"Ignore short labels or tiny cards shorter than this character count."
			)
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.marginCriticMinChars))
					.onChange(async (value) => {
						const parsed = parseInt(value, 10);
						if (!Number.isNaN(parsed)) {
							this.plugin.settings.marginCriticMinChars = Math.max(
								5,
								Math.min(2000, parsed)
							);
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Margin Critic model override")
			.setDesc(
				"Optional fast/cheap model id just for Margin Critic (e.g. deepseek/deepseek-v4.1-flash-1214). Leave blank to use your main model."
			)
			.addText((text) =>
				text
					.setPlaceholder("(use main model)")
					.setValue(this.plugin.settings.marginCriticModel)
					.onChange(async (value) => {
						this.plugin.settings.marginCriticModel = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('Show "Checked · Silent" badge on accurate notes')
			.setDesc(
				"When the critic stays silent because your note looks solid, stamp a subtle green top-right badge without adding a new card."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.marginCriticSilentBadge)
					.onChange(async (value) => {
						this.plugin.settings.marginCriticSilentBadge = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Bypass preview modal for Margin Critic triggers")
			.setDesc(
				"Off by default (strict preview). Turn on only if you want Live Margin Critic to evaluate newly finished cards smoothly without popping the preview modal each time."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.marginCriticSkipPreview)
					.onChange(async (value) => {
						this.plugin.settings.marginCriticSkipPreview = value;
						await this.plugin.saveSettings();
					})
			);
	}

	displayUpdatesSettings(containerEl: HTMLElement): void {
		containerEl.createEl("h2", { text: "Updates (macOS)" });

		containerEl.createEl("p", {
			cls: "augmented-canvas-update-status",
			text:
				this.plugin.updateMessage ||
				"Updates are checked only when you click Check for updates. Nothing runs in the background.",
		});

		const isMac = Platform.isMacOS;
		if (!isMac) {
			containerEl.createEl("p", {
				cls: "augmented-canvas-update-platform",
				text: "In-app update checks, installation and rollback are macOS only. On other platforms, update manually from a release. No network request is made.",
			});
		}

		new Setting(containerEl)
			.setName("Check for updates")
			.setDesc(
				isMac
					? "Queries the public GitHub Releases API for this repository (no login, no BRAT). Metadata only: shows installed and newer stable versions and release notes before you choose Install or Cancel."
					: "Disabled on this platform. No update check runs."
			)
			.addButton((button) => {
				button
					.setButtonText("Check for updates")
					.setDisabled(this.plugin.updateBusy || !isMac)
					.onClick(async () => {
						await this.plugin.checkForUpdates();
						this.display();
					});
			});

		const plan = this.plugin.updatePlan;
		if (plan) {
			containerEl.createEl("p", {
				cls: "augmented-canvas-update-versions",
				text: `Installed ${plan.installedVersion} \u2192 ${plan.version} (${plan.tag}). Release notes are unverified and shown as plain text:`,
			});
			// Notes are untrusted: sanitized plain text only, never innerHTML or
			// markdown rendering, so no remote images or markup load.
			containerEl.createEl("pre", {
				cls: "augmented-canvas-update-notes",
				text: plan.notesText,
			});
			new Setting(containerEl)
				.setName(`Install v${plan.version}`)
				.setDesc(
					"Downloads the pinned assets, verifies the Ed25519 signature and hashes, backs up the current files outside Sync, then replaces only main.js, manifest.json and styles.css."
				)
				.addButton((button) => {
					button
						.setButtonText("Install")
						.setCta()
						.setDisabled(this.plugin.updateBusy)
						.onClick(async () => {
							await this.plugin.installReviewedUpdate();
							this.display();
						});
				})
				.addButton((button) => {
					button
						.setButtonText("Cancel")
						.setDisabled(this.plugin.updateBusy)
						.onClick(() => {
							this.plugin.cancelReviewedUpdate();
							this.display();
						});
				});
		}

		new Setting(containerEl)
			.setName("Restore previous version")
			.setDesc(
				"Offline restore of the last backup kept outside your vault (in Application Support, not Sync). Replaces only main.js, manifest.json and styles.css; never touches data.json or your notes."
			)
			.addButton((button) => {
				button
					.setButtonText("Restore backup")
					.setDisabled(this.plugin.updateBusy || !isMac)
					.onClick(async () => {
						await this.plugin.rollbackUpdate();
						this.display();
					});
			});
	}

	displaySystemPromptsSettings(containerEl: HTMLElement): void {
		const setting = new Setting(containerEl);

		setting
			.setName("Add system prompts")
			.setClass("augmented-canvas-setting-item")
			.setDesc("Add your own named system prompts.");

		const nameInput = new TextComponent(setting.controlEl);
		nameInput.setPlaceholder("Name");

		let promptInput: TextAreaComponent;
		setting.addTextArea((component) => {
			component.inputEl.rows = 6;
			component.setPlaceholder("Prompt");
			component.inputEl.addClass("augmented-canvas-settings-prompt");
			promptInput = component;
		});

		setting.addButton((button) => {
			button
				.setIcon("lucide-plus")
				.setTooltip("Add")
				.onClick(async (buttonEl: any) => {
					const name = nameInput.inputEl.value;
					const prompt = promptInput.inputEl.value;

					if (!name || !prompt) {
						new Notice(
							name ? "Prompt missing" : "Name missing"
						);
						return;
					}

					if (
						!this.plugin.settings.systemPrompts.filter(
							(systemPrompt: SystemPrompt) =>
								systemPrompt.act === name
						).length &&
						!this.plugin.settings.userSystemPrompts.filter(
							(systemPrompt: SystemPrompt) =>
								systemPrompt.act === name
						).length
					) {
						this.plugin.settings.userSystemPrompts.push({
							id:
								this.plugin.settings.systemPrompts.length +
								this.plugin.settings.userSystemPrompts.length,
							act: name,
							prompt,
						});
						await this.plugin.saveSettings();
						this.display();
					} else {
						buttonEl.stopImmediatePropagation();
						new Notice("This system prompt name already exists");
					}
				});
		});

		const listContainer = containerEl.createEl("div", {
			cls: "augmented-canvas-list-container",
		});

		this.plugin.settings.userSystemPrompts.forEach(
			(systemPrompt: SystemPrompt) => {
				const listElement = listContainer.createEl("div", {
					cls: "augmented-canvas-list-element",
				});

				const nameInput = new TextComponent(listElement);
				nameInput.setValue(systemPrompt.act);

				const promptInput = new TextAreaComponent(listElement);
				promptInput.inputEl.addClass(
					"augmented-canvas-settings-prompt"
				);
				promptInput.setValue(systemPrompt.prompt);

				const buttonSave = new ButtonComponent(listElement);
				buttonSave
					.setIcon("lucide-save")
					.setTooltip("Save")
					.onClick(async (buttonEl: any) => {
						const name = nameInput.inputEl.value;
						const prompt = promptInput.inputEl.value;

						this.plugin.settings.userSystemPrompts =
							this.plugin.settings.userSystemPrompts.map(
								(systemPrompt2: SystemPrompt) =>
									systemPrompt2.id === systemPrompt.id
										? { ...systemPrompt2, act: name, prompt }
										: systemPrompt2
							);
						await this.plugin.saveSettings();
						this.display();
						new Notice("System prompt updated");
					});

				const buttonDelete = new ButtonComponent(listElement);
				buttonDelete
					.setIcon("lucide-trash")
					.setTooltip("Delete")
					.onClick(async (buttonEl: any) => {
						this.plugin.settings.userSystemPrompts =
							this.plugin.settings.userSystemPrompts.filter(
								(systemPrompt2: SystemPrompt) =>
									systemPrompt2.id !== systemPrompt.id
							);
						await this.plugin.saveSettings();
						this.display();
						new Notice("System prompt deleted");
					});
			}
		);
	}
}

export default SettingsTab;
