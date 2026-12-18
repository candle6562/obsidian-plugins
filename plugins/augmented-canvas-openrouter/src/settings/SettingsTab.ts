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
import { deviceState } from "../codex/device.ts";
import {
	CODEX_MODEL_SPECS,
	DEFAULT_ISOLATION_POLICY,
	buildCodexEnv,
	resolveCodexExecutable,
	supportedEffortsFor,
	type Effort,
} from "../codex/policy.ts";
import {
	effortForModel,
	setEffortForModel,
	setProvider,
} from "../codex/deviceState.ts";
import { probeCodexSetup } from "../codex/setup.ts";
import {
	homeDir,
	nodePlatform,
	probeExecutablePath,
	probeRunner,
	systemTempDir,
} from "../codex/runtime.ts";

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

		this.displayCodexSettings(containerEl);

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
				"The maximum number of tokens to return from the API. 0 means provider default (max_tokens is omitted, not unlimited). ChatGPT via Codex manages its own output length; this setting is not used there."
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
	}

	displayCodexSettings(containerEl: HTMLElement): void {
		containerEl.createEl("h2", {
			text: "ChatGPT via Codex (macOS, this device)",
		});

		if (Platform.isMobile) {
			containerEl.createEl("p", {
				text: "Not available on mobile. Mobile never launches a process; OpenRouter remains the default and still works.",
			});
			return;
		}
		if (nodePlatform() !== "darwin") {
			containerEl.createEl("p", {
				text: "ChatGPT via Codex requires macOS. OpenRouter remains the default on this platform.",
			});
			return;
		}

		const store = deviceState;
		const state = store.get();
		const vaultPath = String(
			(this.app.vault.adapter as any)?.basePath || ""
		);

		containerEl.createEl("p", {
			text: "Runs the installed official Codex CLI with your ChatGPT login. This choice is device-local and never synced. Preview is required before every run; OpenRouter zero-data-retention does not apply to ChatGPT; Codex manages its own output length. Other AI actions stay unavailable while ChatGPT (Codex) is selected and never fall back to OpenRouter.",
		});

		new Setting(containerEl)
			.setName("Enable ChatGPT (Codex) on this Mac")
			.setDesc(
				"Off by default. Only a manual Check setup probes the CLI; nothing is sent without your confirmation in the preview."
			)
			.addToggle((toggle) => {
				toggle.setValue(state.enabled).onChange(async (value) => {
					store.set({ ...store.get(), enabled: value });
					this.display();
				});
			});

		new Setting(containerEl)
			.setName("Provider for Ask AI on this device")
			.setDesc(
				"OpenRouter is the default. Switching never changes your OpenRouter key, URL or model on this or other devices."
			)
			.addDropdown((dropdown) => {
				dropdown.addOption("openrouter", "OpenRouter (default)");
				dropdown.addOption("codex", "ChatGPT via Codex");
				dropdown.setValue(state.provider);
				dropdown.onChange(async (value) => {
					store.set(setProvider(store.get(), value as any));
					this.display();
				});
			});

		new Setting(containerEl)
			.setName("Codex model")
			.setDesc("Only the supported Codex models are offered here.")
			.addDropdown((dropdown) => {
				CODEX_MODEL_SPECS.forEach((spec) => {
					dropdown.addOption(spec.id, spec.label);
				});
				dropdown.setValue(state.codexModel);
				dropdown.onChange(async (value) => {
					store.set({ ...store.get(), codexModel: value });
					this.display();
				});
			});

		const effort = effortForModel(state, state.codexModel);
		new Setting(containerEl)
			.setName("Reasoning effort (per model)")
			.setDesc(
				"Auto uses the Codex default. Each model keeps its own effort choice."
			)
			.addDropdown((dropdown) => {
				for (const option of supportedEffortsFor(state.codexModel)) {
					dropdown.addOption(
						option,
						option === "auto"
							? "Auto"
							: option.charAt(0).toUpperCase() + option.slice(1)
					);
				}
				dropdown.setValue(effort);
				dropdown.onChange(async (value) => {
					store.set(
						setEffortForModel(
							store.get(),
							store.get().codexModel,
							value as Effort
						)
					);
					this.display();
				});
			});

		new Setting(containerEl)
			.setName("Check setup")
			.setDesc(
				"Probes only the CLI version and ChatGPT login status. It never sends a note or a question."
			)
			.addButton((button: ButtonComponent) => {
				button.setButtonText("Check setup").onClick(async () => {
					const current = store.get();
					const home = homeDir();
					const outcome = await probeCodexSetup({
						platform: nodePlatform(),
						isMobile: Platform.isMobile === true,
						enabled: current.enabled,
						model: current.codexModel,
						effort: effortForModel(current, current.codexModel),
						home,
						vaultPath,
						resolveExecutable: () =>
							resolveCodexExecutable({
								home,
								vaultPath,
								probe: probeExecutablePath,
							}),
						run: probeRunner,
						env: buildCodexEnv({ home }),
						cwd: systemTempDir(),
						policy: DEFAULT_ISOLATION_POLICY,
					});
					store.set({
						...store.get(),
						lastSetup: {
							checkedAt: new Date().toISOString(),
							ok: outcome.ok,
							version: outcome.version || undefined,
							login: outcome.login,
							model: current.codexModel,
							effort: effortForModel(current, current.codexModel),
							issues: outcome.issues.map((issue) => issue.code),
						},
					});
					new Notice(outcome.summary, 10000);
					for (const advice of outcome.advice) {
						new Notice(advice, 10000);
					}
					this.display();
				});
			});

		const last = store.get().lastSetup;
		if (last) {
			containerEl.createEl("p", {
				text: `Last Check setup: ${last.ok ? "OK" : "blocked"}${
					last.version ? ` (CLI ${last.version})` : ""
				}, login: ${last.login || "unknown"}${
					last.checkedAt ? `, at ${last.checkedAt}` : ""
				}.`,
			});
		}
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
