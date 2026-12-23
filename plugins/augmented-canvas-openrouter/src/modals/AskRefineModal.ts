// Unified "Ask / Refine AI" interactive popup.
// Combines pre-send comment (default: succinct critique), 1-click Refine card,
// inline outgoing context preview, editable Markdown output, unlimited
// follow-up rounds with Undo, and final choice:
//   - Create as New Card (default for Ask/Critique)
//   - Replace Original Card (default for Refine)
//   - Cancel (zero changes to the Canvas)

import { App, Modal, Notice } from "obsidian";
import type { Canvas, CanvasNode } from "../obsidian/canvas-internal";
import { readNodeContent } from "../obsidian/fileUtil";
import type { AugmentedCanvasSettings } from "../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../llm/pluginApi.ts";
import { buildPreview } from "../privacy/preview.ts";
import { calcCardHeight } from "../canvas/treeLayout.ts";
import { createChildCardOnCanvas } from "../canvas/canvasMaterializer.ts";
import { setCanvasNodeBadge } from "../canvas/badgeDom";
import {
	buildAskRefineFollowUpMessages,
	buildAskRefineInitialMessages,
	cleanRefinedOutput,
	type AskRefineMode,
} from "../refine/refineProtocol.ts";

interface PresetChip {
	label: string;
	mode: AskRefineMode;
	prompt: string;
	edgeLabel: string;
	runImmediately?: boolean;
}

const PRESETS: PresetChip[] = [
	{
		label: "Critique (default)",
		mode: "ask",
		prompt: "",
		edgeLabel: "Critique",
	},
	{
		label: "Refine card",
		mode: "refine",
		prompt: "",
		edgeLabel: "Refined",
		runImmediately: true,
	},
	{
		label: "Deepen",
		mode: "ask",
		prompt:
			"Identify the most important edge case or deeper implication missing from this note. Be concise.",
		edgeLabel: "Deepen",
	},
	{
		label: "Summarize",
		mode: "ask",
		prompt: "Summarize the core idea in 2–4 crisp bullet points.",
		edgeLabel: "Summary",
	},
	{
		label: "Counterexample",
		mode: "ask",
		prompt:
			"Give one concrete counterexample or failure mode that challenges this note. Be succinct.",
		edgeLabel: "Counterexample",
	},
];

export class AskRefineModal extends Modal {
	private settings: AugmentedCanvasSettings;
	private canvas: Canvas;
	private node: CanvasNode;
	private initialMode: AskRefineMode;
	private autoRunOnOpen: boolean;

	private originalText = "";
	private parentContext = "";
	private mode: AskRefineMode = "ask";
	private edgeLabel = "Critique";
	private hasResult = false;
	private draftHistory: string[] = [];
	private instructionHistory: string[] = [];
	private busy = false;
	private closed = false;

	private badgeEl!: HTMLElement;
	private statusEl!: HTMLElement;
	private promptInput!: HTMLTextAreaElement;
	private runBtn!: HTMLButtonElement;
	private previewBox!: HTMLElement;
	private resultSection!: HTMLElement;
	private draftTextarea!: HTMLTextAreaElement;
	private followUpInput!: HTMLInputElement;
	private followUpBtn!: HTMLButtonElement;
	private undoBtn!: HTMLButtonElement;
	private createNewBtn!: HTMLButtonElement;
	private replaceBtn!: HTMLButtonElement;

	constructor(
		app: App,
		settings: AugmentedCanvasSettings,
		canvas: Canvas,
		node: CanvasNode,
		options: { initialMode?: AskRefineMode; autoRun?: boolean } = {}
	) {
		super(app);
		this.settings = settings;
		this.canvas = canvas;
		this.node = node;
		this.initialMode = options.initialMode ?? "ask";
		this.mode = this.initialMode;
		this.autoRunOnOpen = options.autoRun ?? settings.askRefineAutoRun;
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-ask-refine-modal");

		await this.canvas.requestSave();
		this.originalText = (await readNodeContent(this.node))?.trim() || "";
		if (!this.originalText) {
			new Notice("Select a card with text first.");
			this.close();
			return;
		}

		// Gather immediate parent card text for light background context.
		const parents = this.canvas
			.getEdgesForNode(this.node)
			.filter((e) => e.to.node.id === this.node.id)
			.map((e) => e.from.node);
		const parentParts: string[] = [];
		for (const p of parents.slice(0, 2)) {
			const txt = (await readNodeContent(p))?.trim();
			if (txt) parentParts.push(txt.slice(0, 600));
		}
		this.parentContext = parentParts.join("\n\n");

		// Header
		const header = contentEl.createDiv({ cls: "ac-modal-header-row" });
		header.createEl("h2", { text: "Ask / Refine AI" });
		this.badgeEl = header.createEl("span", {
			cls: "ac-guide-pill ac-badge-purple",
			text: this.mode === "refine" ? "Refine mode" : "Critique default",
		});

		this.statusEl = contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Leave blank + Run for succinct critique ("${this.settings.askAiDefaultPrompt}"), click Refine card to rewrite, or type any comment.`,
		});

		// Collapsible original note preview
		const origDetails = contentEl.createEl("details", {
			cls: "ac-inline-preview-details",
		});
		origDetails.createEl("summary", { text: "Show original card" });
		origDetails.createEl("pre", {
			cls: "ac-original-preview-pre",
			text: this.originalText,
		});

		// Preset chips
		const chipsRow = contentEl.createDiv({ cls: "ac-preset-chips" });
		for (const preset of PRESETS) {
			const chip = chipsRow.createEl("button", {
				text: preset.label,
				cls: "ac-preset-chip",
				attr: { type: "button" },
			});
			chip.addEventListener("click", () => {
				this.mode = preset.mode;
				this.edgeLabel = preset.edgeLabel;
				this.promptInput.value = preset.prompt;
				this.updateModeUI();
				this.renderInlinePreview();
				if (preset.runImmediately) {
					void this.runInitial();
				} else {
					this.promptInput.focus();
				}
			});
		}

		// Initial comment / instruction box + Run button
		const promptWrap = contentEl.createDiv({
			cls: "augmented-canvas-modal-field",
		});
		this.promptInput = promptWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-ask-textarea",
			placeholder:
				"Comment or instruction (leave blank for succinct critique, Cmd/Ctrl+Enter to run)…",
		});
		this.promptInput.addEventListener("input", () => {
			if (this.promptInput.value.trim()) {
				this.mode = "ask";
				const trimmed = this.promptInput.value.trim();
				this.edgeLabel =
					trimmed.length > 44 ? `${trimmed.slice(0, 41)}…` : trimmed;
			} else {
				this.edgeLabel = this.mode === "refine" ? "Refined" : "Critique";
			}
			this.renderInlinePreview();
		});
		this.promptInput.addEventListener("keydown", (ev) => {
			if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
				ev.preventDefault();
				void this.runInitial();
			}
		});

		const runRow = contentEl.createDiv({ cls: "ac-modal-footer-split" });
		this.previewBox = runRow.createDiv({ cls: "ac-inline-preview-compact" });
		const runRight = runRow.createDiv({ cls: "ac-modal-btn-group" });
		this.runBtn = runRight.createEl("button", {
			text: "Run",
			cls: "mod-cta",
			attr: { type: "button" },
		});
		this.runBtn.addEventListener("click", () => void this.runInitial());

		// Editable result + follow-up section (shown once a response arrives)
		this.resultSection = contentEl.createDiv({ cls: "ac-result-section" });
		this.resultSection.style.display = "none";

		const draftWrap = this.resultSection.createDiv({
			cls: "augmented-canvas-modal-field",
		});
		draftWrap.createEl("label", {
			text: "Response / refined draft (editable)",
			cls: "ac-field-label",
		});
		this.draftTextarea = draftWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-refine-textarea",
		});

		const followRow = this.resultSection.createDiv({ cls: "ac-followup-row" });
		this.followUpInput = followRow.createEl("input", {
			type: "text",
			cls: "ac-followup-input",
			placeholder:
				"Ask a follow-up or tweak (e.g. 'shorter', 'add a counterexample', 'rewrite as bullets')…",
		});
		this.followUpBtn = followRow.createEl("button", {
			text: "Follow Up",
			attr: { type: "button" },
		});
		this.followUpBtn.addEventListener("click", () => void this.runFollowUp());
		this.followUpInput.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter") {
				ev.preventDefault();
				void this.runFollowUp();
			}
		});

		// Bottom commit actions
		const footer = contentEl.createDiv({ cls: "ac-modal-footer-split" });
		const leftGroup = footer.createDiv({ cls: "ac-modal-btn-group" });
		this.undoBtn = leftGroup.createEl("button", {
			text: "Undo Round",
			attr: { type: "button" },
		});
		this.undoBtn.style.display = "none";
		this.undoBtn.addEventListener("click", () => this.undoRound());

		const rightGroup = footer.createDiv({ cls: "ac-modal-btn-group" });
		const cancelBtn = rightGroup.createEl("button", {
			text: "Cancel",
			attr: { type: "button" },
		});
		cancelBtn.addEventListener("click", () => this.close());

		this.createNewBtn = rightGroup.createEl("button", {
			text: "Create as New Card",
			attr: { type: "button" },
		});
		this.createNewBtn.style.display = "none";
		this.createNewBtn.addEventListener("click", () => void this.createNewCard());

		this.replaceBtn = rightGroup.createEl("button", {
			text: "Replace Original Card",
			attr: { type: "button" },
		});
		this.replaceBtn.style.display = "none";
		this.replaceBtn.addEventListener("click", () => void this.replaceOriginal());

		this.updateModeUI();
		this.renderInlinePreview();

		if (this.autoRunOnOpen) {
			void this.runInitial();
		} else {
			window.setTimeout(() => this.promptInput.focus(), 10);
		}
	}

	private effectiveInstruction(): string {
		const typed = this.promptInput.value.trim();
		if (typed) return typed;
		return this.mode === "refine" ? "" : this.settings.askAiDefaultPrompt;
	}

	private updateModeUI() {
		if (!this.hasResult) {
			this.badgeEl.setText(
				this.mode === "refine" ? "Refine card" : "Critique / Ask"
			);
			this.runBtn.setText(
				this.mode === "refine" ? "Refine Card" : "Send / Run"
			);
		}
		// Highlight the most natural commit CTA for the active mode.
		this.createNewBtn.toggleClass("mod-cta", this.mode === "ask");
		this.replaceBtn.toggleClass("mod-cta", this.mode === "refine");
	}

	private renderInlinePreview() {
		this.previewBox.empty();
		const messages = buildAskRefineInitialMessages({
			originalText: this.originalText,
			mode: this.mode,
			instruction: this.effectiveInstruction(),
			parentContext: this.parentContext,
		});
		const preview = buildPreview(messages, this.settings.apiModel);
		this.previewBox.createEl("div", {
			cls: "ac-inline-preview-meta",
			text: `${preview.model} · ~${preview.tokenCount} tokens (${preview.percentOfContext}%)`,
		});
		if (this.settings.previewContext) {
			const details = this.previewBox.createEl("details", {
				cls: "ac-inline-preview-details",
			});
			details.createEl("summary", { text: "Preview payload" });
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
	}

	private setBusy(busy: boolean, status?: string) {
		this.busy = busy;
		this.runBtn.disabled = busy;
		this.followUpBtn.disabled = busy;
		this.createNewBtn.disabled = busy;
		this.replaceBtn.disabled = busy;
		this.undoBtn.disabled = busy || this.draftHistory.length <= 1;
		if (status) this.statusEl.setText(status);
	}

	private revealResultArea() {
		this.hasResult = true;
		this.resultSection.style.display = "block";
		this.createNewBtn.style.display = "inline-flex";
		this.replaceBtn.style.display = "inline-flex";
		this.undoBtn.style.display = "inline-flex";
		this.runBtn.removeClass("mod-cta");
		this.runBtn.setText("Re-run");
		this.updateModeUI();
	}

	private async runInitial() {
		if (this.busy) return;
		const instruction = this.effectiveInstruction();
		const messages = buildAskRefineInitialMessages({
			originalText: this.originalText,
			mode: this.mode,
			instruction,
			parentContext: this.parentContext,
		});

		this.setBusy(true, `Calling ${this.settings.apiModel}…`);
		this.badgeEl.setText("Running…");
		try {
			// Preview is already shown inline in this modal.
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				skipPreview: true,
			});
			if (this.closed) return;
			const cleaned = cleanRefinedOutput(resp.text);
			this.draftHistory = [this.originalText, cleaned];
			this.instructionHistory = instruction ? [instruction] : ["Refine card"];
			this.draftTextarea.value = cleaned;
			this.revealResultArea();
			this.badgeEl.setText(
				this.mode === "refine" ? "Refine · Round 1" : "Round 1"
			);
			this.setBusy(
				false,
				"Done. Edit directly, ask a follow-up below, or save to your Canvas."
			);
			this.followUpInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.badgeEl.setText("Error");
			this.setBusy(false, `Request failed: ${msg}`);
			if (!/cancelled/i.test(msg)) new Notice(`Ask / Refine error: ${msg}`);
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
		const roundNum = this.instructionHistory.length + 1;
		this.setBusy(true, `Running Round ${roundNum}…`);
		try {
			const messages = buildAskRefineFollowUpMessages({
				originalText: this.originalText,
				currentDraft,
				mode: this.mode,
				followUpInstruction: instruction,
				previousInstructions: this.instructionHistory,
			});
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				skipPreview: this.settings.skipPreviewForInteractiveModals,
			});
			if (this.closed) return;
			const cleaned = cleanRefinedOutput(resp.text);
			this.draftHistory.push(currentDraft, cleaned);
			this.instructionHistory.push(instruction);
			this.draftTextarea.value = cleaned;
			this.followUpInput.value = "";
			this.badgeEl.setText(`Round ${roundNum}`);
			this.setBusy(
				false,
				`Updated (Round ${roundNum}). Keep iterating or save to your Canvas.`
			);
			this.followUpInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.setBusy(false, `Follow-up failed: ${msg}`);
			if (!/cancelled/i.test(msg)) new Notice(`Follow-up error: ${msg}`);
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

	private async replaceOriginal() {
		const finalText = this.draftTextarea.value.trim();
		if (!finalText) return;
		await this.node.setText(finalText);
		this.node.moveAndResize({
			x: this.node.x,
			y: this.node.y,
			width: this.node.width,
			height: Math.max(
				this.node.height,
				calcCardHeight(finalText, this.node.width || 420) + 28
			),
		});
		setCanvasNodeBadge(this.node, {
			label: "✓ Refined",
			tone: "cyan",
			title: "Updated via Ask / Refine AI",
		});
		await this.canvas.requestSave();
		new Notice("Replaced original card with refined content.");
		this.close();
	}

	private async createNewCard() {
		const finalText = this.draftTextarea.value.trim();
		if (!finalText) return;
		await createChildCardOnCanvas(this.canvas, this.node, {
			text: finalText,
			width: Math.max(390, this.node.width || 420),
			color: this.mode === "refine" ? "5" : "6",
			role: "assistant",
			edgeLabel: this.edgeLabel || "AI response",
			meta: {
				ac_badge:
					this.mode === "refine"
						? { label: "✓ Refined", tone: "cyan" }
						: { label: this.edgeLabel || "AI Critique", tone: "purple" },
			},
		});
		new Notice("Created new card with AI response.");
		this.close();
	}

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}
}
