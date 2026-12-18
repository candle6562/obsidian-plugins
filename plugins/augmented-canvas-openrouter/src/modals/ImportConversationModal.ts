// Modal for importing an existing linear conversation (pasted transcript or
// explicitly selected vault Markdown note) into an auto-generated Canvas tree.

import { App, Modal, Notice, Setting, TFile } from "obsidian";
import { chunkTranscript, parseTranscript } from "../importer/transcriptParser.ts";
import type { ImportMode } from "../importer/conversationToTree.ts";
import type { ImportConversationInput } from "../actions/importer/importConversation.ts";

export class ImportConversationModal extends Modal {
	private onSubmit: (input: ImportConversationInput) => void;

	constructor(app: App, onSubmit: (input: ImportConversationInput) => void) {
		super(app);
		this.onSubmit = onSubmit;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-import-modal");

		contentEl.createEl("h2", { text: "Import Conversation to Canvas Tree" });
		contentEl.createEl("p", {
			text: "Paste a transcript (ChatGPT, Claude, Codex, Pi, Markdown, or JSON) or load a single Markdown note. Everything goes through your preview gate before sending.",
			cls: "setting-item-description",
		});

		let mode: ImportMode = "topic-tree";
		let titleHint = "";
		let includeVerbatim = false;
		let rawText = "";

		new Setting(contentEl)
			.setName("Board style")
			.setDesc("Topic tree clusters themes & decisions; Socratic Skill Tree builds a live-resumable 0–5 mastery board.")
			.addDropdown((dd) => {
				dd.addOption("topic-tree", "Topic & Branch Tree (any conversation)")
					.addOption("socratic-board", "Socratic Skill Tree (resumable 0–5 mastery)")
					.setValue(mode)
					.onChange((val) => {
						mode = val === "socratic-board" ? "socratic-board" : "topic-tree";
					});
			});

		new Setting(contentEl)
			.setName("Optional topic title")
			.setDesc("Leave blank to let the model infer the title from the conversation.")
			.addText((text) => {
				text.setPlaceholder("e.g. Distributed consensus deep dive").onChange(
					(val) => {
						titleHint = val;
					}
				);
			});

		new Setting(contentEl)
			.setName("Include verbatim turn quotes")
			.setDesc("Append short blockquoted excerpts from the original transcript under generated cards.")
			.addToggle((toggle) => {
				toggle.setValue(includeVerbatim).onChange((val) => {
					includeVerbatim = val;
				});
			});

		// Optional single-note loader (explicit user selection only).
		const mdFiles = this.app.vault
			.getMarkdownFiles()
			.sort((a, b) => b.stat.mtime - a.stat.mtime)
			.slice(0, 60);

		const textareaWrap = contentEl.createDiv({
			cls: "augmented-canvas-modal-field",
		});
		const statsEl = contentEl.createEl("div", {
			cls: "setting-item-description augmented-canvas-import-stats",
			text: "0 turns · 0 chunks · ~0 tokens",
		});

		const textarea = textareaWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea augmented-canvas-import-textarea",
		});
		textarea.placeholder =
			"Paste conversation transcript here...\n\nUser: Teach me Raft consensus\nAssistant: ...";

		const refreshStats = () => {
			const turns = parseTranscript(rawText);
			const chunks = chunkTranscript(turns);
			const totalTokens = chunks.reduce((s, c) => s + c.estimatedTokens, 0);
			statsEl.setText(
				`${turns.length} turns · ${chunks.length} ${
					chunks.length === 1 ? "chunk" : "chunks"
				} · ~${totalTokens.toLocaleString()} tokens`
			);
		};

		if (mdFiles.length > 0) {
			new Setting(contentEl)
				.setName("Or load from a vault note")
				.setDesc("Explicitly pick one Markdown note to populate the box above.")
				.addDropdown((dd) => {
					dd.addOption("", "— Select a note —");
					for (const file of mdFiles) {
						dd.addOption(file.path, file.path);
					}
					dd.onChange(async (selectedPath) => {
						if (!selectedPath) return;
						const abstractFile = this.app.vault.getAbstractFileByPath(selectedPath);
						if (abstractFile instanceof TFile) {
							rawText = await this.app.vault.cachedRead(abstractFile);
							textarea.value = rawText;
							if (!titleHint) titleHint = abstractFile.basename;
							refreshStats();
							new Notice(`Loaded "${abstractFile.basename}" into importer.`);
						}
					});
				});
		}

		textarea.addEventListener("input", () => {
			rawText = textarea.value;
			refreshStats();
		});

		const actions = contentEl.createDiv({ cls: "augmented-canvas-modal-actions" });
		const cancelBtn = actions.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		const generateBtn = actions.createEl("button", {
			text: "Generate Canvas Tree",
			cls: "mod-cta",
		});
		generateBtn.addEventListener("click", () => {
			if (!rawText.trim()) {
				new Notice("Paste a conversation or choose a note first.");
				return;
			}
			this.close();
			this.onSubmit({
				rawText,
				mode,
				titleHint: titleHint.trim() || undefined,
				includeVerbatimExcerpts: includeVerbatim,
			});
		});

		window.setTimeout(() => textarea.focus(), 10);
	}

	onClose() {
		this.contentEl.empty();
	}
}
