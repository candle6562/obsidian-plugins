// Instant in-modal iterative "Refine with AI" dialog.
// Clicking Refine immediately runs Round 1 (no pre-prompt popup), opens an
// editable draft box, supports unlimited follow-up refinement rounds, and lets
// you Apply to Card (update in place), Create as New Card, or Cancel.

import { App, Modal, Notice } from "obsidian";
import type { Canvas, CanvasNode } from "../obsidian/canvas-internal";
import { readNodeContent } from "../obsidian/fileUtil";
import type { AugmentedCanvasSettings } from "../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../llm/pluginApi.ts";
import { calcCardHeight } from "../canvas/treeLayout.ts";
import { createChildCardOnCanvas } from "../canvas/canvasMaterializer.ts";
import { setCanvasNodeBadge } from "../canvas/badgeDom";
import {
	buildFollowUpRefineMessages,
	buildInitialRefineMessages,
	cleanRefinedOutput,
} from "../refine/refineProtocol.ts";

export class RefineCardModal extends Modal {
	private settings: AugmentedCanvasSettings;
	private canvas: Canvas;
	private node: CanvasNode;
	private originalText = "";
	private parentContext = "";
	private draftHistory: string[] = [];
	private instructionHistory: string[] = [];
	private busy = false;
	private closed = false;

	private statusEl!: HTMLElement;
	private roundBadgeEl!: HTMLElement;
	private draftTextarea!: HTMLTextAreaElement;
	private followUpInput!: HTMLInputElement;
	private refineBtn!: HTMLButtonElement;
	private undoBtn!: HTMLButtonElement;
	private applyBtn!: HTMLButtonElement;
	private newCardBtn!: HTMLButtonElement;

	constructor(
		app: App,
		settings: AugmentedCanvasSettings,
		canvas: Canvas,
		node: CanvasNode
	) {
		super(app);
		this.settings = settings;
		this.canvas = canvas;
		this.node = node;
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-refine-modal");

		await this.canvas.requestSave();
		this.originalText = (await readNodeContent(this.node))?.trim() || "";
		if (!this.originalText) {
			new Notice("Select a card with text to refine.");
			this.close();
			return;
		}

		// Gather immediate parent text (optional light background context).
		const parents = this.canvas
			.getEdgesForNode(this.node)
			.filter((e) => e.to.node.id === this.node.id)
			.map((e) => e.from.node);
		const parentParts: string[] = [];
		for (const p of parents.slice(0, 2)) {
			const txt = (await readNodeContent(p))?.trim();
			if (txt) parentParts.push(txt.slice(0, 500));
		}
		this.parentContext = parentParts.join("\n\n");

		// Header
		const header = contentEl.createDiv({ cls: "ac-modal-header-row" });
		header.createEl("h2", { text: "Refine with AI" });
		this.roundBadgeEl = header.createEl("span", {
			cls: "ac-guide-pill ac-badge-purple",
			text: "Refining…",
		});

		this.statusEl = contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Calling ${this.settings.apiModel}… edit the draft directly or ask a follow-up below.`,
		});

		// Collapsible original card for comparison
		const origDetails = contentEl.createEl("details", {
			cls: "ac-inline-preview-details",
		});
		origDetails.createEl("summary", { text: "Show original card" });
		origDetails.createEl("pre", {
			cls: "ac-original-preview-pre",
			text: this.originalText,
		});

		// Editable refined draft
		const draftWrap = contentEl.createDiv({ cls: "augmented-canvas-modal-field" });
		draftWrap.createEl("label", {
			text: "Refined content (editable)",
			cls: "ac-field-label",
		});
		this.draftTextarea = draftWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-refine-textarea",
		});
		this.draftTextarea.value = this.originalText;

		// Follow-up refinement bar
		const followRow = contentEl.createDiv({ cls: "ac-followup-row" });
		this.followUpInput = followRow.createEl("input", {
			type: "text",
			cls: "ac-followup-input",
			placeholder:
				"Ask a follow-up or tweak (e.g. 'make it shorter', 'add a concrete example', 'why does X hold?')…",
		});
		this.refineBtn = followRow.createEl("button", {
			text: "Refine Again",
			attr: { type: "button" },
		});
		this.refineBtn.addEventListener("click", () => void this.runFollowUp());
		this.followUpInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				void this.runFollowUp();
			}
		});

		// Action footer
		const footer = contentEl.createDiv({ cls: "ac-modal-footer-split" });
		const leftGroup = footer.createDiv({ cls: "ac-modal-btn-group" });
		this.undoBtn = leftGroup.createEl("button", {
			text: "Undo Round",
			attr: { type: "button" },
		});
		this.undoBtn.disabled = true;
		this.undoBtn.addEventListener("click", () => this.undoRound());

		const rightGroup = footer.createDiv({ cls: "ac-modal-btn-group" });
		const cancelBtn = rightGroup.createEl("button", {
			text: "Cancel",
			attr: { type: "button" },
		});
		cancelBtn.addEventListener("click", () => this.close());

		this.newCardBtn = rightGroup.createEl("button", {
			text: "Create as New Card",
			attr: { type: "button" },
		});
		this.newCardBtn.addEventListener("click", () => void this.createNewCard());

		this.applyBtn = rightGroup.createEl("button", {
			text: "Apply to Card",
			cls: "mod-cta",
			attr: { type: "button" },
		});
		this.applyBtn.addEventListener("click", () => void this.applyToOriginal());

		// Immediately run Round 1 without any extra prompt popup!
		void this.runInitialRefine();
	}

	private setBusy(busy: boolean, statusText?: string) {
		this.busy = busy;
		this.refineBtn.disabled = busy;
		this.applyBtn.disabled = busy;
		this.newCardBtn.disabled = busy;
		this.undoBtn.disabled = busy || this.draftHistory.length <= 1;
		if (statusText) this.statusEl.setText(statusText);
	}

	private async runInitialRefine() {
		this.setBusy(true, `Refining with ${this.settings.apiModel}…`);
		try {
			const messages = buildInitialRefineMessages(
				this.originalText,
				this.parentContext
			);
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				skipPreview: this.settings.skipPreviewForInteractiveModals,
			});
			if (this.closed) return;
			const cleaned = cleanRefinedOutput(resp.text);
			this.draftHistory = [this.originalText, cleaned];
			this.draftTextarea.value = cleaned;
			this.roundBadgeEl.setText("Round 1");
			this.setBusy(
				false,
				"Refined draft ready. Edit directly, ask a follow-up, or click Apply to Card."
			);
			this.followUpInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.roundBadgeEl.setText("Error");
			this.setBusy(false, `Refine failed: ${msg}`);
			if (!/cancelled/i.test(msg)) new Notice(`Refine error: ${msg}`);
		}
	}

	private async runFollowUp() {
		if (this.busy) return;
		const instruction = this.followUpInput.value.trim();
		if (!instruction) {
			this.followUpInput.focus();
			return;
		}
		const currentDraft = this.draftTextarea.value.trim() || this.originalText;
		this.setBusy(true, `Running round ${this.draftHistory.length}…`);
		try {
			const messages = buildFollowUpRefineMessages({
				originalText: this.originalText,
				currentDraft,
				followUpInstruction: instruction,
				previousInstructions: this.instructionHistory,
			});
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				skipPreview: this.settings.skipPreviewForInteractiveModals,
			});
			if (this.closed) return;
			const cleaned = cleanRefinedOutput(resp.text);
			this.draftHistory.push(currentDraft);
			this.draftHistory.push(cleaned);
			this.instructionHistory.push(instruction);
			this.draftTextarea.value = cleaned;
			this.followUpInput.value = "";
			const roundNum = this.instructionHistory.length + 1;
			this.roundBadgeEl.setText(`Round ${roundNum}`);
			this.setBusy(
				false,
				`Updated (Round ${roundNum}). Keep refining or click Apply to Card.`
			);
			this.followUpInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.setBusy(false, `Follow-up failed: ${msg}`);
			if (!/cancelled/i.test(msg)) new Notice(`Refine error: ${msg}`);
		}
	}

	private undoRound() {
		if (this.draftHistory.length <= 1) return;
		this.draftHistory.pop();
		const prev = this.draftHistory[this.draftHistory.length - 1];
		if (prev !== undefined) {
			this.draftTextarea.value = prev;
			this.statusEl.setText("Reverted to previous draft.");
		}
		this.undoBtn.disabled = this.draftHistory.length <= 1;
	}

	private async applyToOriginal() {
		const finalText = this.draftTextarea.value.trim();
		if (!finalText) return;
		await this.node.setText(finalText);
		const targetHeight = Math.max(
			this.node.height,
			calcCardHeight(finalText, this.node.width || 420) + 28
		);
		this.node.moveAndResize({
			x: this.node.x,
			y: this.node.y,
			width: this.node.width,
			height: targetHeight,
		});
		setCanvasNodeBadge(this.node, {
			label: "✓ Refined",
			tone: "cyan",
			title: "Refined with AI",
		});
		await this.canvas.requestSave();
		new Notice("Applied refined content to card.");
		this.close();
	}

	private async createNewCard() {
		const finalText = this.draftTextarea.value.trim();
		if (!finalText) return;
		await createChildCardOnCanvas(this.canvas, this.node, {
			text: finalText,
			width: Math.max(390, this.node.width || 420),
			color: "5",
			role: "assistant",
			edgeLabel: "Refined",
			meta: {
				ac_badge: { label: "✓ Refined", tone: "cyan" },
			},
		});
		new Notice("Created new card with refined content.");
		this.close();
	}

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}
}
