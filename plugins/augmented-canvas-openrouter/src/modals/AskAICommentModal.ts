// Pre-send comment modal for "Ask AI".
// Empty submit sends the configured succinct-critique default; typing any
// comment overrides it. When `previewContext` is enabled, the exact outgoing
// payload and token estimate render inline so you only ever see ONE modal.

import { App, Modal } from "obsidian";
import type { ChatMessage } from "../llm/openrouterClient.ts";
import { buildPreview } from "../privacy/preview.ts";
import type { AugmentedCanvasSettings } from "../settings/AugmentedCanvasSettings";

export interface AskAICommentResult {
	prompt: string;
	edgeLabel: string;
	usedDefault: boolean;
}

const PRESETS: Array<{ label: string; prompt: string; edgeLabel: string }> = [
	{ label: "Critique (default)", prompt: "", edgeLabel: "Critique" },
	{
		label: "Deepen",
		prompt: "Identify the most important edge case or deeper implication missing from this note. Be concise.",
		edgeLabel: "Deepen",
	},
	{
		label: "Summarize",
		prompt: "Summarize the core idea in 2–4 crisp bullet points.",
		edgeLabel: "Summary",
	},
	{
		label: "Counterexample",
		prompt: "Give one concrete counterexample or failure mode that challenges this note. Be succinct.",
		edgeLabel: "Counterexample",
	},
];

export class AskAICommentModal extends Modal {
	private settings: AugmentedCanvasSettings;
	private buildOutgoingMessages: (prompt: string) => ChatMessage[];
	private onConfirm: (result: AskAICommentResult) => void;
	private settled = false;

	constructor(
		app: App,
		options: {
			settings: AugmentedCanvasSettings;
			buildOutgoingMessages: (prompt: string) => ChatMessage[];
			onConfirm: (result: AskAICommentResult) => void;
		}
	) {
		super(app);
		this.settings = options.settings;
		this.buildOutgoingMessages = options.buildOutgoingMessages;
		this.onConfirm = options.onConfirm;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-ask-modal");

		contentEl.createEl("h2", { text: "Ask AI" });
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Leave blank to run default: "${this.settings.askAiDefaultPrompt}"`,
		});

		let comment = "";

		const chipsRow = contentEl.createDiv({ cls: "ac-preset-chips" });
		const textarea = contentEl.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-ask-textarea",
		});
		textarea.placeholder =
			"Add a comment or question (or press Cmd/Ctrl+Enter to run default succinct critique)...";

		const previewBox = contentEl.createDiv({ cls: "ac-inline-preview" });

		const effectivePrompt = () =>
			comment.trim() ? comment.trim() : this.settings.askAiDefaultPrompt;

		const renderPreview = () => {
			previewBox.empty();
			const messages = this.buildOutgoingMessages(effectivePrompt());
			const preview = buildPreview(messages, this.settings.apiModel);

			previewBox.createEl("div", {
				cls: "ac-inline-preview-meta",
				text: `Model: ${preview.model} · ~${preview.tokenCount} tokens (${preview.percentOfContext}% of context) · ${preview.messages.length} messages`,
			});

			if (this.settings.previewContext) {
				const details = previewBox.createEl("details", {
					cls: "ac-inline-preview-details",
				});
				details.createEl("summary", {
					text: "Preview exact outgoing payload",
				});
				const list = details.createDiv({
					cls: "augmented-canvas-preview-messages",
				});
				for (const msg of preview.messages) {
					const block = list.createDiv({
						cls: "augmented-canvas-preview-message",
					});
					block.createEl("strong", { text: msg.role });
					block.createEl("pre", { text: msg.content });
				}
			}
		};

		for (const preset of PRESETS) {
			const chip = chipsRow.createEl("button", {
				text: preset.label,
				cls: "ac-preset-chip",
				attr: { type: "button" },
			});
			chip.addEventListener("click", () => {
				comment = preset.prompt;
				textarea.value = preset.prompt;
				renderPreview();
				textarea.focus();
			});
		}

		textarea.addEventListener("input", () => {
			comment = textarea.value;
			renderPreview();
		});

		const submit = () => {
			if (this.settled) return;
			this.settled = true;
			const trimmed = comment.trim();
			const usedDefault = !trimmed;
			const prompt = usedDefault
				? this.settings.askAiDefaultPrompt
				: trimmed;
			const edgeLabel = usedDefault
				? "Critique"
				: trimmed.length > 44
					? `${trimmed.slice(0, 41)}…`
					: trimmed;
			this.close();
			this.onConfirm({ prompt, edgeLabel, usedDefault });
		};

		textarea.addEventListener("keydown", (event) => {
			if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
				event.preventDefault();
				submit();
			}
		});

		renderPreview();

		const actions = contentEl.createDiv({
			cls: "augmented-canvas-modal-actions",
		});
		const cancelBtn = actions.createEl("button", {
			text: "Cancel",
			attr: { type: "button" },
		});
		cancelBtn.addEventListener("click", () => this.close());

		const sendBtn = actions.createEl("button", {
			text: "Send",
			cls: "mod-cta",
			attr: { type: "button" },
		});
		sendBtn.addEventListener("click", submit);

		window.setTimeout(() => textarea.focus(), 10);
	}

	onClose() {
		this.contentEl.empty();
	}
}
