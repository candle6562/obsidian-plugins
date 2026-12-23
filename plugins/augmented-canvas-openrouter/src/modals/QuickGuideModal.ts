// In-app Quick Guide modal explaining the Socratic Tutor, Conversation Importer,
// Live Margin Critic, card badges, and bottom action buttons.

import { App, Modal } from "obsidian";

export class QuickGuideModal extends Modal {
	constructor(app: App) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("augmented-canvas-guide-modal");

		contentEl.createEl("h2", {
			text: "Augmented Canvas — Quick Guide",
		});
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: "Everything below respects your Preview-before-send and OpenRouter ZDR privacy settings. Every feature can be toggled in Settings → Augmented Canvas (OpenRouter).",
		});

		const addSection = (title: string, items: Array<[string, string]>) => {
			const sec = contentEl.createDiv({ cls: "ac-guide-section" });
			sec.createEl("h3", { text: title });
			const list = sec.createEl("ul", { cls: "ac-guide-list" });
			for (const [label, desc] of items) {
				const li = list.createEl("li");
				li.createEl("strong", { text: `${label}: ` });
				li.appendText(desc);
			}
		};

		addSection("1. Single AI Dropdown (Sparkles Icon on Any Card)", [
			[
				"Ask / Refine AI",
				"One unified popup: leave blank + Run for a succinct critique, click Refine card to rewrite immediately, or type any comment. Edit the response directly, run follow-up rounds, then Create as New Card or Replace Original Card.",
			],
			[
				"Socratic Lite (3–5 Q popup)",
				"Runs a tight comprehension check strictly on that card inside a popup. At the end, pick Update Original Card, Attach Summary Card, Attach Full Q&A Card, or Close cleanly.",
			],
			[
				"Everything else in one menu",
				"Full Socratic Tutor, Margin Critic check, AI generated questions, Create flashcards, and this Quick Guide all live cleanly under the single sparkles dropdown.",
			],
		]);

		addSection("2. Full Socratic Tutor (Live Skill Tree)", [
			[
				"Start or resume",
				"Command Palette → Socratic Tutor: Start or resume session (or click the graduation-cap icon on any card). Works with Jane Street's CLI save-state / resume-from blocks too.",
			],
			[
				"Diagnostic → Mastery Heatmap",
				"Answers 3–5 probing questions first, then builds your 0–5 Skill Map hub and fans out color-coded subskill branches (neutral → red → orange → yellow → cyan → green).",
			],
			[
				"Always-visible card buttons",
				"Use Reply, Evaluate, Just tell me, Harder / Easier, and ↻ Spaced Review directly at the bottom of cards.",
			],
			[
				"Red Misconceptions & Tangents",
				"Errors auto-fork a red side card with ↻ Re-test / Resolved buttons. Click ↗ Tangent for a dashed-blue non-Socratic side exploration that won't affect mastery scoring.",
			],
			[
				"Endgame & Retention",
				"Once every branch hits target mastery (4/5 or 5/5), click ★ Final Exam on the hub to spawn the converging Boss Node. Use ↗ Distill → Note on any branch to save a clean permanent Markdown note.",
			],
		]);

		addSection("2. Import Conversation → Canvas Tree", [
			[
				"Dump any chat",
				"Command Palette → Import conversation to Canvas tree. Paste a ChatGPT, Claude, Codex, Pi, Markdown, or JSON transcript — or pick one vault .md note.",
			],
			[
				"Two board modes",
				"Topic & Branch Tree clusters themes, decisions, and open questions; Socratic Skill Tree builds a live-resumable 0–5 mastery board.",
			],
		]);

		addSection("3. Live Margin Critic (Opt-In Card Trigger)", [
			[
				"Off by default",
				"Enable per canvas via Command Palette → Margin Critic: Toggle live commentary on this canvas, or enable globally in Settings.",
			],
			[
				"Quiet when you're right",
				"Waits until you finish editing a card (blur + debounce). Accurate notes get a subtle ✓ Checked · Silent badge; disagreements or subtle gaps spawn a right-side margin card with ★ Probe Socratically, Explain why, and Dismiss.",
			],
		]);

		const legend = contentEl.createDiv({ cls: "ac-guide-section" });
		legend.createEl("h3", { text: "Top-Right Badge & Mastery Legend" });
		const row = legend.createDiv({ cls: "ac-guide-badges" });
		const samples: Array<[string, string]> = [
			["5/5 · Mastery", "green"],
			["4/5 · Independent", "cyan"],
			["3/5 · With help", "yellow"],
			["2/5 · Focus", "orange"],
			["1/5 · Weakest", "red"],
			["✓ Checked · Silent", "green"],
			["⚡ Disagreement spotted", "yellow"],
			["+ Deeper angle", "purple"],
			["No mastery impact", "blue"],
		];
		for (const [label, tone] of samples) {
			row.createEl("span", {
				cls: `ac-guide-pill ac-badge-${tone}`,
				text: label,
			});
		}

		const actions = contentEl.createDiv({ cls: "augmented-canvas-modal-actions" });
		const closeBtn = actions.createEl("button", {
			text: "Got it",
			cls: "mod-cta",
		});
		closeBtn.addEventListener("click", () => this.close());
	}

	onClose() {
		this.contentEl.empty();
	}
}
