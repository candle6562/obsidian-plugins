// Opt-in Live Margin Critic Canvas controller.
// Watches card edit completion (debounced after blur/save, never mid-typing),
// routes all requests through the preview-gated OpenRouter client
// (`src/llm/pluginApi.ts`), stays silent when notes are solid, and spawns a
// side commentary card only when disagreeing or spotting a high-value gap.

import { around } from "monkey-around";
import { App, Notice, type Plugin } from "obsidian";
import type { Canvas, CanvasNode } from "../../obsidian/canvas-internal";
import { readNodeContent } from "../../obsidian/fileUtil";
import type { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { getActiveCanvas } from "../../utils";
import {
	createChildCardOnCanvas,
	createSideCardOnCanvas,
	findCanvasNodeById,
} from "../../canvas/canvasMaterializer.ts";
import { badgeForMarginCritic } from "../../canvas/cardBadges.ts";
import { ensureCanvasHud, setCanvasNodeBadge } from "../../canvas/badgeDom";
import {
	buildCriticExplainMessages,
	buildMarginCriticMessages,
	hashCardContent,
	parseMarginCriticResponse,
	shouldEvaluateCardForCritic,
} from "../../critic/marginCritic.ts";
import { startSocraticSession } from "../socratic/canvasSocratic";

const STATUS_PILL_CLASS = "ac-critic-status-pill";

export class LiveMarginCriticController {
	private plugin: Plugin;
	private getSettings: () => AugmentedCanvasSettings;
	private canvasOverrides = new Map<string, boolean>();
	private timers = new Map<string, ReturnType<typeof setTimeout>>();
	private inFlight = new Set<string>();
	private patchedCanvasProto = false;

	constructor(plugin: Plugin, getSettings: () => AugmentedCanvasSettings) {
		this.plugin = plugin;
		this.getSettings = getSettings;
	}

	private canvasKey(canvas: Canvas | null | undefined): string {
		const filePath = (canvas as any)?.view?.file?.path;
		return typeof filePath === "string" && filePath ? filePath : "__active__";
	}

	isEnabledForCanvas(canvas: Canvas | null | undefined): boolean {
		const key = this.canvasKey(canvas);
		if (this.canvasOverrides.has(key)) {
			return Boolean(this.canvasOverrides.get(key));
		}
		return this.getSettings().marginCriticEnabled;
	}

	toggleForActiveCanvas(): boolean {
		const canvas = getActiveCanvas(this.plugin.app);
		if (!canvas) {
			new Notice("Open a Canvas first to toggle Live Margin Critic.");
			return false;
		}
		const key = this.canvasKey(canvas);
		const next = !this.isEnabledForCanvas(canvas);
		this.canvasOverrides.set(key, next);
		this.syncStatusPill(canvas);
		new Notice(
			next
				? `Live Margin Critic ON for this canvas (${this.getSettings().marginCriticMode}).`
				: "Live Margin Critic paused for this canvas."
		);
		return next;
	}

	install(): void {
		const attach = () => {
			const leaves = this.plugin.app.workspace.getLeavesOfType("canvas");
			for (const leaf of leaves) {
				const canvas = (leaf.view as any)?.canvas as Canvas | undefined;
				if (!canvas) continue;
				this.syncStatusPill(canvas);

				if (!this.patchedCanvasProto && canvas.constructor?.prototype) {
					this.patchedCanvasProto = true;
					const controller = this;
					const uninstaller = around(canvas.constructor.prototype, {
						requestSave(next: any) {
							return function (this: Canvas, ...args: any[]) {
								const res = next.apply(this, args);
								controller.onCanvasActivity(this);
								return res;
							};
						},
					});
					this.plugin.register(uninstaller);
				}
			}
		};

		this.plugin.app.workspace.onLayoutReady(() => {
			attach();
			this.plugin.registerEvent(
				this.plugin.app.workspace.on("layout-change", () => {
					window.setTimeout(attach, 40);
				})
			);
			this.plugin.registerEvent(
				this.plugin.app.workspace.on("active-leaf-change", () => {
					window.setTimeout(attach, 40);
				})
			);
		});

		this.plugin.register(() => {
			for (const timer of this.timers.values()) clearTimeout(timer);
			this.timers.clear();
		});
	}

	refreshAllStatusPills(): void {
		const leaves = this.plugin.app.workspace.getLeavesOfType("canvas");
		for (const leaf of leaves) {
			const canvas = (leaf.view as any)?.canvas as Canvas | undefined;
			if (canvas) this.syncStatusPill(canvas);
		}
	}

	private syncStatusPill(canvas: Canvas): void {
		const hud = ensureCanvasHud(canvas);
		if (!hud) return;
		const existing = hud.querySelector(
			`:scope > .${STATUS_PILL_CLASS}`
		) as HTMLButtonElement | null;

		const enabled = this.isEnabledForCanvas(canvas);
		if (!enabled) {
			if (existing) existing.remove();
			return;
		}

		const settings = this.getSettings();
		const pill = existing ?? document.createElement("button");
		pill.type = "button";
		pill.className = STATUS_PILL_CLASS;
		pill.textContent = `● Margin Critic: ON (${settings.marginCriticMode})`;
		pill.title =
			"Live Margin Critic watches finished cards on this canvas. Click to pause.";

		if (!existing) {
			pill.addEventListener("click", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				this.toggleForActiveCanvas();
			});
			hud.insertBefore(pill, hud.firstChild);
		}
	}

	private onCanvasActivity(canvas: Canvas): void {
		this.syncStatusPill(canvas);
		if (!this.isEnabledForCanvas(canvas)) return;

		const settings = this.getSettings();
		if (!settings.apiKey?.trim()) return;

		const nodes = this.iterateNodes(canvas);
		for (const node of nodes) {
			// Wait until the user has finished editing (blurred out of edit mode).
			if (node.isEditing) {
				const pending = this.timers.get(node.id);
				if (pending) {
					clearTimeout(pending);
					this.timers.delete(node.id);
				}
				continue;
			}
			const text = (node.text || "").trim();
			const meta: any = node.getData?.() || {};
			const check = shouldEvaluateCardForCritic({
				text,
				meta,
				minChars: settings.marginCriticMinChars,
				lastEvaluatedHash: meta.ac_critic_hash,
				dismissedHash: meta.ac_critic_dismissed_hash,
			});
			if (!check.eligible) continue;

			const prevTimer = this.timers.get(node.id);
			if (prevTimer) clearTimeout(prevTimer);

			const timer = setTimeout(() => {
				this.timers.delete(node.id);
				if (!this.isEnabledForCanvas(canvas)) return;
				if (node.isEditing) return;
				void this.evaluateNode(canvas, node, { manual: false });
			}, settings.marginCriticDebounceMs);
			this.timers.set(node.id, timer);
		}
	}

	private iterateNodes(canvas: Canvas): CanvasNode[] {
		const col: any = canvas?.nodes;
		if (!col) return [];
		if (typeof col.values === "function") return Array.from(col.values());
		if (Array.isArray(col)) return col;
		return [];
	}

	private effectiveSettings(): AugmentedCanvasSettings {
		const base = this.getSettings();
		return {
			...base,
			apiModel: base.marginCriticModel?.trim() || base.apiModel,
			previewContext: base.marginCriticSkipPreview
				? false
				: base.previewContext,
		};
	}

	/**
	 * Evaluate a single card with the Margin Critic (either automatically via
	 * debounced trigger or manually via command palette).
	 */
	async evaluateNode(
		canvas: Canvas,
		node: CanvasNode,
		options: { manual?: boolean } = {}
	): Promise<void> {
		if (!canvas || !node || this.inFlight.has(node.id)) return;
		const settings = this.effectiveSettings();
		if (!settings.apiKey?.trim()) {
			if (options.manual) {
				new Notice("Please set your OpenRouter API key in the plugin settings.");
			}
			return;
		}

		const text = (await readNodeContent(node))?.trim() || "";
		const meta: any = node.getData?.() || {};
		const check = shouldEvaluateCardForCritic({
			text,
			meta,
			minChars: settings.marginCriticMinChars,
			lastEvaluatedHash: meta.ac_critic_hash,
			dismissedHash: meta.ac_critic_dismissed_hash,
			forceManual: options.manual,
		});
		if (!check.eligible) {
			if (options.manual) {
				new Notice("Nothing to check on this card.");
			}
			return;
		}

		this.inFlight.add(node.id);
		try {
			// Gather immediate parent card text (if any) for minimal local context.
			const parents = canvas
				.getEdgesForNode(node)
				.filter((e) => e.to.node.id === node.id)
				.map((e) => e.from.node);
			const parentTexts: string[] = [];
			for (const p of parents.slice(0, 2)) {
				const t = (await readNodeContent(p))?.trim();
				if (t) parentTexts.push(t.slice(0, 500));
			}

			if (options.manual) {
				new Notice("Margin Critic checking selected card...");
			}

			const messages = buildMarginCriticMessages(
				text,
				settings.marginCriticMode,
				parentTexts.join("\n\n")
			);
			const response = await sendNonStreaming(
				this.plugin.app,
				settings,
				messages,
				{ isJSON: true }
			);

			const decision = parseMarginCriticResponse(response.text, response.json);
			node.setData({ ac_critic_hash: check.hash } as any);

			if (!decision.intervene) {
				if (settings.marginCriticSilentBadge) {
					setCanvasNodeBadge(node, badgeForMarginCritic("silent"));
				}
				if (options.manual) {
					new Notice("Margin Critic: Note looks solid (no issues spotted).");
				}
				await canvas.requestSave();
				return;
			}

			const isDisagree = decision.kind === "disagreement";
			setCanvasNodeBadge(
				node,
				badgeForMarginCritic(isDisagree ? "disagreement" : "deepen")
			);

			const prefix = isDisagree ? "⚡ Margin Critic" : "+ Margin Critic";
			const body = [
				`#### ${prefix}: ${decision.headline}`,
				"",
				decision.commentary,
			].join("\n");

			await createSideCardOnCanvas(canvas, node, {
				text: body,
				side: "right",
				width: 420,
				color: isDisagree ? "3" : "6",
				role: "assistant",
				edgeLabel: decision.edgeLabel,
				meta: {
					ac_critic_role: "commentary",
					ac_critic_source_id: node.id,
					ac_critic_source_hash: check.hash,
					ac_badge: isDisagree
						? { label: "Factual flaw", tone: "red" }
						: { label: "Deepen", tone: "purple" },
				},
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (options.manual && !/cancelled/i.test(msg)) {
				new Notice(`Margin Critic error: ${msg}`);
			}
		} finally {
			this.inFlight.delete(node.id);
		}
	}

	async handleProbeSocratically(criticCard: CanvasNode): Promise<void> {
		const canvas = getActiveCanvas(this.plugin.app);
		if (!canvas || !criticCard) return;
		const meta: any = criticCard.getData?.() || {};
		const sourceNode =
			typeof meta.ac_critic_source_id === "string"
				? findCanvasNodeById(canvas, meta.ac_critic_source_id)
				: undefined;
		const sourceText = sourceNode
			? (await readNodeContent(sourceNode))?.trim() || ""
			: "";
		const topic =
			sourceText
				.split(/\r?\n/)[0]
				?.replace(/^#+\s*/, "")
				.slice(0, 72) || "Concept Check";
		await startSocraticSession(this.plugin.app, this.getSettings(), {
			topic,
			seedNode: criticCard,
		});
	}

	async handleExplainWhy(criticCard: CanvasNode): Promise<void> {
		const canvas = getActiveCanvas(this.plugin.app);
		if (!canvas || !criticCard) return;
		const settings = this.getSettings();
		if (!settings.apiKey?.trim()) {
			new Notice("Please set your OpenRouter API key in the plugin settings.");
			return;
		}
		const meta: any = criticCard.getData?.() || {};
		const sourceNode =
			typeof meta.ac_critic_source_id === "string"
				? findCanvasNodeById(canvas, meta.ac_critic_source_id)
				: undefined;
		const sourceText = sourceNode
			? (await readNodeContent(sourceNode))?.trim() || ""
			: "";
		const criticText = (await readNodeContent(criticCard))?.trim() || "";

		new Notice("Generating detailed explanation / counterexample...");
		try {
			const resp = await sendNonStreaming(
				this.plugin.app,
				settings,
				buildCriticExplainMessages(sourceText, criticText)
			);
			await createChildCardOnCanvas(canvas, criticCard, {
				text: `#### Explanation & Counterexample\n\n${resp.text.trim()}`,
				width: 430,
				color: "5",
				role: "assistant",
				edgeLabel: "Why",
				meta: {
					ac_critic_role: "explanation",
					ac_badge: { label: "Explanation", tone: "cyan" },
				},
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (!/cancelled/i.test(msg)) new Notice(`Explain error: ${msg}`);
		}
	}

	async handleDismiss(criticCard: CanvasNode): Promise<void> {
		const canvas = getActiveCanvas(this.plugin.app);
		if (!canvas || !criticCard) return;
		const meta: any = criticCard.getData?.() || {};
		const sourceNode =
			typeof meta.ac_critic_source_id === "string"
				? findCanvasNodeById(canvas, meta.ac_critic_source_id)
				: undefined;
		if (sourceNode) {
			const hash =
				meta.ac_critic_source_hash ||
				hashCardContent((await readNodeContent(sourceNode)) || "");
			sourceNode.setData({ ac_critic_dismissed_hash: hash } as any);
			setCanvasNodeBadge(sourceNode, null);
		}
		canvas.removeNode(criticCard);
		await canvas.requestSave();
		new Notice("Margin commentary dismissed.");
	}
}
