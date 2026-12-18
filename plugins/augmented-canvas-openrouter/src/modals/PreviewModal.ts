import { Modal, App, Setting, Notice } from "obsidian";
import type { SendPreview } from "../privacy/preview.ts";

/**
 * Preview-before-send modal: shows the exact outgoing messages and a
 * conservative token count. Send resolves true, Cancel/close resolves false.
 */
export class PreviewModal extends Modal {
	private preview: SendPreview;
	private resolve: (value: boolean) => void;
	private settled = false;

	constructor(app: App, preview: SendPreview, resolve: (value: boolean) => void) {
		super(app);
		this.preview = preview;
		this.resolve = resolve;
	}

	private settle(value: boolean): void {
		if (this.settled) return;
		this.settled = true;
		this.resolve(value);
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText("Send this to the model?");
		contentEl.addClass("augmented-canvas-preview");

		const header = [
			this.preview.providerLabel ? `Provider: ${this.preview.providerLabel}` : null,
			`Model: ${this.preview.model}`,
			this.preview.effort ? `Effort: ${this.preview.effort}` : null,
			`~${this.preview.tokenCount} tokens`,
			this.preview.providerLabel ? null : `(${this.preview.percentOfContext}% of context)`,
			`${this.preview.chars} characters`,
		].filter(Boolean);
		contentEl.createEl("p", { text: header.join(" · ") });
		if (this.preview.truncated) {
			contentEl.createEl("p", {
				cls: "augmented-canvas-preview-truncated",
				text: "Truncated: some context was cut to fit the input budget. Only the text below is sent.",
			});
		}
		for (const notice of this.preview.notices || []) {
			contentEl.createEl("p", { cls: "augmented-canvas-preview-notice", text: notice });
		}

		const list = contentEl.createEl("div", {
			cls: "augmented-canvas-preview-messages",
		});
		for (const message of this.preview.messages) {
			const block = list.createEl("div", {
				cls: "augmented-canvas-preview-message",
			});
			block.createEl("strong", { text: message.role });
			block.createEl("pre", { text: message.content });
		}

		new Setting(contentEl)
			.addButton((button) =>
				button
					.setButtonText("Cancel")
					.setTooltip("Send nothing")
					.onClick(() => {
						this.settle(false);
						this.close();
					})
			)
			.addButton((button) =>
				button
					.setButtonText("Send")
					.setCta()
					.onClick(() => {
						this.settle(true);
						this.close();
					})
			);
	}

	onClose(): void {
		// Closing the modal without choosing Send is a cancel.
		this.settle(false);
		this.contentEl.empty();
	}
}

export function confirmPreview(app: App, preview: SendPreview): Promise<boolean> {
	return new Promise((resolve) => {
		new PreviewModal(app, preview, resolve).open();
	});
}

export function notifyError(error: unknown): void {
	new Notice(
		error instanceof Error ? error.message : String(error ?? "Unknown error"),
		8000
	);
}
