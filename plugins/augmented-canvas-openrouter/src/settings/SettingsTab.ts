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

		this.displayUpdatesSettings(containerEl);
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
