// Modal to start a new Socratic Tutor session or resume from a saved CLI/Canvas state.

import { App, Modal, Setting } from "obsidian";

export interface StartSocraticModalResult {
	kind: "start";
	topic: string;
	targetLevel: 4 | 5;
}

export interface ResumeSocraticModalResult {
	kind: "resume";
	stateText: string;
}

export type SocraticModalResult =
	| StartSocraticModalResult
	| ResumeSocraticModalResult;

export class SocraticSessionModal extends Modal {
	private defaultTopic: string;
	private defaultMode: "start" | "resume";
	private onSubmit: (result: SocraticModalResult) => void;

	constructor(
		app: App,
		options: {
			defaultTopic?: string;
			defaultMode?: "start" | "resume";
			onSubmit: (result: SocraticModalResult) => void;
		}
	) {
		super(app);
		this.defaultTopic = options.defaultTopic || "";
		this.defaultMode = options.defaultMode || "start";
		this.onSubmit = options.onSubmit;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-socratic-modal");

		contentEl.createEl("h2", { text: "Socratic Tutor" });

		let mode: "start" | "resume" = this.defaultMode;
		let topic = this.defaultTopic;
		let targetLevel: 4 | 5 = 4;
		let stateText = "";

		const bodyEl = contentEl.createDiv();

		const renderBody = () => {
			bodyEl.empty();

			new Setting(bodyEl)
				.setName("Mode")
				.setDesc("Start a fresh diagnostic & skill tree, or resume a saved state block.")
				.addDropdown((dd) => {
					dd.addOption("start", "Start new session")
						.addOption("resume", "Resume from saved state")
						.setValue(mode)
						.onChange((value) => {
							mode = value === "resume" ? "resume" : "start";
							renderBody();
						});
				});

			if (mode === "start") {
				new Setting(bodyEl)
					.setName("Topic")
					.setDesc("What do you want to master? (e.g. Raft consensus, TCP congestion control)")
					.addText((text) => {
						text.setPlaceholder("Enter topic...")
							.setValue(topic)
							.onChange((val) => {
								topic = val;
							});
						text.inputEl.style.width = "100%";
						window.setTimeout(() => text.inputEl.focus(), 10);
					});

				new Setting(bodyEl)
					.setName("Target mastery level")
					.setDesc("4/5 = independent; 5/5 = full mastery (edge cases + teach it).")
					.addDropdown((dd) => {
						dd.addOption("4", "4/5 — Independent (default)")
							.addOption("5", "5/5 — Full mastery")
							.setValue(String(targetLevel))
							.onChange((val) => {
								targetLevel = val === "5" ? 5 : 4;
							});
					});
			} else {
				const areaWrap = bodyEl.createDiv({ cls: "augmented-canvas-modal-field" });
				areaWrap.createEl("label", {
					text: "Paste saved state block (JSON or Jane Street CLI ASCII skill map)",
				});
				const textarea = areaWrap.createEl("textarea", {
					cls: "augmented-canvas-modal-textarea augmented-canvas-import-textarea",
				});
				textarea.placeholder = "resume from:\nTopic: ...\n...";
				textarea.value = stateText;
				textarea.addEventListener("input", () => {
					stateText = textarea.value;
				});
				window.setTimeout(() => textarea.focus(), 10);
			}

			const actions = bodyEl.createDiv({ cls: "augmented-canvas-modal-actions" });
			const cancelBtn = actions.createEl("button", { text: "Cancel" });
			cancelBtn.addEventListener("click", () => this.close());

			const goBtn = actions.createEl("button", {
				text: mode === "start" ? "Start Diagnostic" : "Resume on Canvas",
				cls: "mod-cta",
			});
			goBtn.addEventListener("click", () => {
				if (mode === "start") {
					if (!topic.trim()) return;
					this.close();
					this.onSubmit({
						kind: "start",
						topic: topic.trim(),
						targetLevel,
					});
				} else {
					if (!stateText.trim()) return;
					this.close();
					this.onSubmit({
						kind: "resume",
						stateText,
					});
				}
			});
		};

		renderBody();
	}

	onClose() {
		this.contentEl.empty();
	}
}
