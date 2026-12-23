// In-modal "Socratic Lite" condensed comprehension check (3-5 questions).
// Keeps the Canvas completely uncluttered during Q&A, then lets the user choose:
//   1) Update Original Card (with editable improved note)
//   2) Attach Summary Card (1 compact card)
//   3) Attach Full Q&A Card (1 transcript + verdict card)
//   4) Upgrade to Full Socratic (multi-subskill Canvas tree)
//   5) Close (leave Canvas untouched)

import { App, Modal, Notice } from "obsidian";
import type { Canvas, CanvasNode } from "../obsidian/canvas-internal";
import { readNodeContent } from "../obsidian/fileUtil";
import type { AugmentedCanvasSettings } from "../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../llm/pluginApi.ts";
import { calcCardHeight } from "../canvas/treeLayout.ts";
import { createChildCardOnCanvas } from "../canvas/canvasMaterializer.ts";
import { setCanvasNodeBadge } from "../canvas/badgeDom";
import {
	badgeForLiteVerdict,
	buildSocraticLiteStartMessages,
	buildSocraticLiteTurnMessages,
	createSocraticLiteState,
	formatLiteFullSessionCard,
	formatLiteSummaryCard,
	parseSocraticLiteResponse,
	verdictToCanvasColor,
	type LiteActionKind,
	type SocraticLiteState,
} from "../socratic/liteProtocol.ts";
import { startSocraticSession } from "../actions/socratic/canvasSocratic";

export class SocraticLiteModal extends Modal {
	private settings: AugmentedCanvasSettings;
	private canvas: Canvas;
	private node: CanvasNode;
	private state!: SocraticLiteState;
	private parentContext = "";
	private busy = false;
	private closed = false;

	private progressBadgeEl!: HTMLElement;
	private threadEl!: HTMLElement;
	private composerWrap!: HTMLElement;
	private verdictWrap!: HTMLElement;
	private answerInput!: HTMLTextAreaElement;
	private submitBtn!: HTMLButtonElement;
	private tellBtn!: HTMLButtonElement;
	private harderBtn!: HTMLButtonElement;
	private easierBtn!: HTMLButtonElement;
	private wrapBtn!: HTMLButtonElement;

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
		contentEl.addClass("augmented-canvas-lite-modal");

		await this.canvas.requestSave();
		const cardText = (await readNodeContent(this.node))?.trim() || "";
		if (!cardText) {
			new Notice("Select a card with content to run Socratic Lite.");
			this.close();
			return;
		}

		const parents = this.canvas
			.getEdgesForNode(this.node)
			.filter((e) => e.to.node.id === this.node.id)
			.map((e) => e.from.node);
		const parentParts: string[] = [];
		for (const p of parents.slice(0, 2)) {
			const txt = (await readNodeContent(p))?.trim();
			if (txt) parentParts.push(txt.slice(0, 400));
		}
		this.parentContext = parentParts.join("\n\n");

		this.state = createSocraticLiteState(
			cardText,
			this.settings.socraticLiteQuestionCount
		);

		// Header
		const header = contentEl.createDiv({ cls: "ac-modal-header-row" });
		header.createEl("h2", {
			text: `Socratic Lite — ${this.state.topic}`,
		});
		this.progressBadgeEl = header.createEl("span", {
			cls: "ac-guide-pill ac-badge-purple",
			text: `Starting (0/${this.state.maxQuestions})…`,
		});

		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Quick ${this.state.maxQuestions}-question check strictly on this card. Nothing is added to your board until you finish and pick how to save.`,
		});

		// Scrollable Q&A log
		this.threadEl = contentEl.createDiv({ cls: "ac-lite-thread" });

		// Active answer composer (hidden once verdict arrives)
		this.composerWrap = contentEl.createDiv({ cls: "ac-lite-composer" });
		this.answerInput = this.composerWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-lite-answer-input",
			placeholder: "Type your answer… (Cmd/Ctrl+Enter to submit)",
		});
		this.answerInput.addEventListener("keydown", (ev) => {
			if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
				ev.preventDefault();
				void this.sendTurn("answer");
			}
		});

		const btnBar = this.composerWrap.createDiv({ cls: "ac-modal-footer-split" });
		const leftBtns = btnBar.createDiv({ cls: "ac-modal-btn-group" });
		this.tellBtn = leftBtns.createEl("button", {
			text: "Just tell me",
			attr: { type: "button" },
		});
		this.tellBtn.addEventListener("click", () => void this.sendTurn("just-tell-me"));

		this.easierBtn = leftBtns.createEl("button", {
			text: "Easier",
			attr: { type: "button" },
		});
		this.easierBtn.addEventListener("click", () => void this.sendTurn("easier"));

		this.harderBtn = leftBtns.createEl("button", {
			text: "Harder",
			attr: { type: "button" },
		});
		this.harderBtn.addEventListener("click", () => void this.sendTurn("harder"));

		const rightBtns = btnBar.createDiv({ cls: "ac-modal-btn-group" });
		this.wrapBtn = rightBtns.createEl("button", {
			text: "Wrap up now",
			attr: { type: "button" },
		});
		this.wrapBtn.addEventListener("click", () => void this.sendTurn("wrap-up"));

		this.submitBtn = rightBtns.createEl("button", {
			text: "Submit Answer",
			cls: "mod-cta",
			attr: { type: "button" },
		});
		this.submitBtn.addEventListener("click", () => void this.sendTurn("answer"));

		// Verdict area (shown at the end)
		this.verdictWrap = contentEl.createDiv({ cls: "ac-lite-verdict" });
		this.verdictWrap.style.display = "none";

		void this.startCheck();
	}

	private setBusy(busy: boolean) {
		this.busy = busy;
		this.submitBtn.disabled = busy;
		this.tellBtn.disabled = busy;
		this.harderBtn.disabled = busy;
		this.easierBtn.disabled = busy;
		this.wrapBtn.disabled = busy || this.state.questionsAsked === 0;
	}

	private renderThread(loadingText?: string) {
		this.threadEl.empty();
		for (const turn of this.state.turns) {
			const bubble = this.threadEl.createDiv({
				cls: `ac-lite-bubble ${
					turn.role === "tutor" ? "ac-lite-tutor" : "ac-lite-user"
				}`,
			});
			const meta = bubble.createDiv({ cls: "ac-lite-bubble-meta" });
			meta.createEl("strong", {
				text: turn.role === "tutor" ? "Tutor" : "You",
			});
			if (turn.tag) {
				meta.createEl("span", {
					cls: "ac-guide-pill ac-badge-purple",
					text: turn.tag,
				});
			}
			bubble.createEl("div", {
				cls: "ac-lite-bubble-body",
				text: turn.text,
			});
		}
		if (loadingText) {
			this.threadEl.createDiv({
				cls: "ac-lite-loading",
				text: loadingText,
			});
		}
		this.threadEl.scrollTop = this.threadEl.scrollHeight;
	}

	private async startCheck() {
		this.setBusy(true);
		this.renderThread(`Preparing Question 1 of ${this.state.maxQuestions}…`);
		try {
			const messages = buildSocraticLiteStartMessages(
				this.state,
				this.parentContext
			);
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				isJSON: true,
				skipPreview: this.settings.skipPreviewForInteractiveModals,
			});
			if (this.closed) return;

			const parsed = parseSocraticLiteResponse(
				resp.text,
				resp.json,
				this.state.originalCardText
			);
			this.state.questionsAsked = 1;
			this.state.turns.push({
				role: "tutor",
				text: parsed.question || resp.text.trim(),
				tag: parsed.tag || `Q1/${this.state.maxQuestions}`,
			});
			this.progressBadgeEl.setText(`Lite 1/${this.state.maxQuestions}`);
			this.renderThread();
			this.setBusy(false);
			this.answerInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.renderThread(`Error: ${msg}`);
			this.setBusy(false);
			if (!/cancelled/i.test(msg)) new Notice(`Socratic Lite error: ${msg}`);
		}
	}

	private async sendTurn(action: LiteActionKind) {
		if (this.busy) return;
		const answer = this.answerInput.value.trim();
		if (action === "answer" && !answer) {
			this.answerInput.focus();
			return;
		}

		if (action === "harder") this.state.difficulty = "harder";
		else if (action === "easier") this.state.difficulty = "easier";

		if (answer) {
			this.state.turns.push({
				role: "user",
				text: answer,
				tag: action !== "answer" ? action : undefined,
			});
			this.answerInput.value = "";
		} else if (action !== "answer") {
			this.state.turns.push({
				role: "user",
				text: `[${action}]`,
			});
		}

		this.setBusy(true);
		const isFinishing =
			action === "wrap-up" ||
			(action !== "just-tell-me" &&
				this.state.questionsAsked >= this.state.maxQuestions);
		this.renderThread(
			isFinishing
				? "Evaluating session and drafting verdict…"
				: `Thinking on Question ${this.state.questionsAsked + 1}/${this.state.maxQuestions}…`
		);

		try {
			const messages = buildSocraticLiteTurnMessages(this.state, {
				userAnswer: answer || undefined,
				action,
			});
			const resp = await sendNonStreaming(this.app, this.settings, messages, {
				isJSON: true,
				skipPreview: this.settings.skipPreviewForInteractiveModals,
			});
			if (this.closed) return;

			const parsed = parseSocraticLiteResponse(
				resp.text,
				resp.json,
				this.state.originalCardText
			);

			if (parsed.done && parsed.verdict) {
				this.state.completed = true;
				this.state.verdict = parsed.verdict;
				this.renderThread();
				this.renderVerdict();
				this.setBusy(false);
				return;
			}

			this.state.questionsAsked += 1;
			const combined = [parsed.feedback, parsed.question]
				.filter(Boolean)
				.join("\n\n");
			this.state.turns.push({
				role: "tutor",
				text: combined || resp.text.trim(),
				tag:
					parsed.tag ||
					`Q${this.state.questionsAsked}/${this.state.maxQuestions}`,
			});
			this.progressBadgeEl.setText(
				`Lite ${this.state.questionsAsked}/${this.state.maxQuestions}`
			);
			this.renderThread();
			this.setBusy(false);
			this.answerInput.focus();
		} catch (error) {
			if (this.closed) return;
			const msg = error instanceof Error ? error.message : String(error);
			this.renderThread(`Error: ${msg}`);
			this.setBusy(false);
			if (!/cancelled/i.test(msg)) new Notice(`Socratic Lite error: ${msg}`);
		}
	}

	private renderVerdict() {
		const v = this.state.verdict;
		if (!v) return;

		this.composerWrap.style.display = "none";
		this.verdictWrap.style.display = "block";
		this.verdictWrap.empty();

		const badge = badgeForLiteVerdict(v.status);
		this.progressBadgeEl.className = `ac-guide-pill ac-badge-${badge.tone}`;
		this.progressBadgeEl.setText(badge.label);

		const top = this.verdictWrap.createDiv({ cls: "ac-modal-header-row" });
		top.createEl("h3", { text: `Verdict: ${v.headline}` });
		top.createEl("span", {
			cls: `ac-guide-pill ac-badge-${badge.tone}`,
			text: badge.label,
		});

		if (v.nailed.length > 0) {
			const box = this.verdictWrap.createDiv({ cls: "ac-verdict-list" });
			box.createEl("strong", { text: "Nailed:" });
			const ul = box.createEl("ul");
			for (const item of v.nailed) ul.createEl("li", { text: item });
		}
		if (v.gaps.length > 0) {
			const box = this.verdictWrap.createDiv({ cls: "ac-verdict-list" });
			box.createEl("strong", { text: "Gaps / edge cases to watch:" });
			const ul = box.createEl("ul");
			for (const item of v.gaps) ul.createEl("li", { text: item });
		}
		if (v.takeaway) {
			this.verdictWrap.createEl("p", {
				cls: "ac-verdict-takeaway",
				text: `Takeaway: ${v.takeaway}`,
			});
		}

		// Editable improved note draft for "Update Original Card"
		const noteWrap = this.verdictWrap.createDiv({
			cls: "augmented-canvas-modal-field",
		});
		noteWrap.createEl("label", {
			text: "Suggested updated note (editable — used if you click Update Original Card)",
			cls: "ac-field-label",
		});
		const updatedTextarea = noteWrap.createEl("textarea", {
			cls: "augmented-canvas-modal-textarea ac-lite-updated-textarea",
		});
		updatedTextarea.value = v.suggestedUpdatedNote;

		const actions = this.verdictWrap.createDiv({
			cls: "ac-verdict-actions",
		});

		const updateOrigBtn = actions.createEl("button", {
			text: "Update Original Card",
			cls: "mod-cta",
			attr: { type: "button" },
		});
		updateOrigBtn.addEventListener("click", async () => {
			const nextText = updatedTextarea.value.trim();
			if (!nextText) return;
			await this.node.setText(nextText);
			this.node.moveAndResize({
				x: this.node.x,
				y: this.node.y,
				width: this.node.width,
				height: Math.max(
					this.node.height,
					calcCardHeight(nextText, this.node.width || 420) + 28
				),
			});
			setCanvasNodeBadge(this.node, badge);
			await this.canvas.requestSave();
			new Notice("Updated original card with Socratic Lite clarifications.");
			this.close();
		});

		const attachSummaryBtn = actions.createEl("button", {
			text: "Attach Summary Card",
			attr: { type: "button" },
		});
		attachSummaryBtn.addEventListener("click", async () => {
			const text = formatLiteSummaryCard(this.state);
			await createChildCardOnCanvas(this.canvas, this.node, {
				text,
				width: 430,
				color: verdictToCanvasColor(v.status),
				role: "assistant",
				edgeLabel: `Socratic Lite (${badge.label})`,
				meta: { ac_badge: badge },
			});
			new Notice("Attached Socratic Lite summary card.");
			this.close();
		});

		const attachFullBtn = actions.createEl("button", {
			text: "Attach Full Q&A Card",
			attr: { type: "button" },
		});
		attachFullBtn.addEventListener("click", async () => {
			const text = formatLiteFullSessionCard(this.state);
			await createChildCardOnCanvas(this.canvas, this.node, {
				text,
				width: 460,
				color: verdictToCanvasColor(v.status),
				role: "assistant",
				edgeLabel: "Socratic Lite Q&A",
				meta: { ac_badge: badge },
			});
			new Notice("Attached full Socratic Lite session card.");
			this.close();
		});

		const upgradeBtn = actions.createEl("button", {
			text: "Upgrade to Full Socratic",
			attr: { type: "button" },
		});
		upgradeBtn.addEventListener("click", () => {
			this.close();
			void startSocraticSession(this.app, this.settings, {
				topic: this.state.topic,
				seedNode: this.node,
			});
		});

		const closeBtn = actions.createEl("button", {
			text: "Close (keep board clean)",
			attr: { type: "button" },
		});
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose() {
		this.closed = true;
		this.contentEl.empty();
	}
}
