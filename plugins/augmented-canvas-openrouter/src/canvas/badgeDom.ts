// Lightweight Obsidian Canvas DOM renderer for:
//   1) Top-right status / role badge pills (`ac_badge`)
//   2) Always-visible bottom card action buttons (`ac-card-footer`)
//   3) Visual card modifiers (`ac_style`: "tangent" dashed blue, "boss" glow)
//
// Reads persisted metadata on each CanvasNode so user Markdown stays untouched
// and decorations restore automatically whenever a saved `.canvas` reopens.

import { around } from "monkey-around";
import type { Plugin } from "obsidian";
import type { Canvas, CanvasNode } from "../obsidian/canvas-internal";
import type { AugmentedCanvasSettings } from "../settings/defaults.ts";
import { normalizeCardBadge, type CardBadge } from "./cardBadges.ts";
import { actionsForCard, type CardActionId } from "./cardActions.ts";

const BADGE_CLASS = "ac-card-badge";
const HAS_BADGE_CLASS = "ac-has-badge";
const FOOTER_CLASS = "ac-card-footer";
const HAS_FOOTER_CLASS = "ac-has-footer";
const TONE_PREFIX = "ac-badge-";

export type CardActionHandler = (
	actionId: CardActionId,
	node: CanvasNode
) => void | Promise<void>;

export interface DecorationContext {
	getSettings: () => AugmentedCanvasSettings;
	onAction: CardActionHandler;
	onOpenGuide?: () => void;
}

const HUD_CLASS = "ac-canvas-hud";
const GUIDE_BTN_CLASS = "ac-canvas-guide-btn";

let activeContext: DecorationContext | null = null;

export function configureCardDecorations(context: DecorationContext): void {
	activeContext = context;
}

function readNodeMeta(node: CanvasNode): Record<string, any> {
	const data = (node.getData?.() as Record<string, any>) || {};
	const unknown = (node.unknownData as Record<string, any>) || {};
	return { ...unknown, ...data };
}

function iterateCanvasNodes(canvas: Canvas): CanvasNode[] {
	const collection: any = canvas?.nodes;
	if (!collection) return [];
	if (typeof collection.values === "function") {
		return Array.from(collection.values());
	}
	if (Array.isArray(collection)) return collection;
	return [];
}

/**
 * Render (or remove) the top-right pill badge, card style classes, and
 * always-visible bottom action buttons on a single CanvasNode's DOM.
 */
export function renderBadgeOnNode(node: CanvasNode): void {
	const hostEl = node?.nodeEl;
	if (!hostEl) return;

	const meta = readNodeMeta(node);
	const settings = activeContext?.getSettings();
	const showBadges = settings ? settings.showCardBadges : true;

	// 1) Visual style classes (dashed tangent card / glowing boss exam card)
	hostEl.classList.toggle("ac-style-tangent", meta.ac_style === "tangent");
	hostEl.classList.toggle("ac-style-boss", meta.ac_style === "boss");

	// 2) Top-right badge pill
	const badge = showBadges ? normalizeCardBadge(meta.ac_badge) : null;
	const existingBadge = hostEl.querySelector(
		`:scope > .${BADGE_CLASS}`
	) as HTMLElement | null;

	if (!badge) {
		if (existingBadge) existingBadge.remove();
		hostEl.classList.remove(HAS_BADGE_CLASS);
	} else {
		const pill = existingBadge ?? document.createElement("div");
		pill.className = `${BADGE_CLASS} ${TONE_PREFIX}${badge.tone}`;
		pill.textContent = badge.label;
		if (badge.title) pill.setAttribute("title", badge.title);
		else pill.removeAttribute("title");
		pill.setAttribute("data-ac-badge-tone", badge.tone);
		if (!existingBadge) hostEl.appendChild(pill);
		hostEl.classList.add(HAS_BADGE_CLASS);
	}

	// 3) Always-visible bottom action button bar
	const existingFooter = hostEl.querySelector(
		`:scope > .${FOOTER_CLASS}`
	) as HTMLElement | null;
	const actions = settings ? actionsForCard(meta, settings) : [];

	if (actions.length === 0) {
		if (existingFooter) existingFooter.remove();
		hostEl.classList.remove(HAS_FOOTER_CLASS);
		return;
	}

	const sig = actions.map((a) => `${a.id}:${a.label}:${a.variant || ""}`).join("|");
	if (existingFooter && existingFooter.getAttribute("data-ac-sig") === sig) {
		hostEl.classList.add(HAS_FOOTER_CLASS);
		return;
	}

	const footer = existingFooter ?? document.createElement("div");
	footer.className = FOOTER_CLASS;
	footer.setAttribute("data-ac-sig", sig);
	footer.innerHTML = "";

	for (const spec of actions) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = `ac-card-btn${
			spec.variant && spec.variant !== "default"
				? ` ac-card-btn-${spec.variant}`
				: ""
		}`;
		btn.textContent = spec.label;
		if (spec.title) btn.setAttribute("title", spec.title);

		// Stop Canvas drag / edit mode from hijacking button clicks.
		const stop = (ev: Event) => {
			ev.stopPropagation();
		};
		btn.addEventListener("pointerdown", stop);
		btn.addEventListener("mousedown", stop);
		btn.addEventListener("dblclick", stop);
		btn.addEventListener("click", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			activeContext?.onAction(spec.id, node);
		});
		footer.appendChild(btn);
	}

	if (!existingFooter) hostEl.appendChild(footer);
	hostEl.classList.add(HAS_FOOTER_CLASS);
}

/**
 * Persist a badge onto a CanvasNode (stored in `.canvas` JSON) and render it.
 */
export function setCanvasNodeBadge(
	node: CanvasNode,
	badge: CardBadge | null
): void {
	if (!node) return;
	const normalized = badge ? normalizeCardBadge(badge) : null;
	node.setData({ ac_badge: normalized ?? undefined } as any);
	renderBadgeOnNode(node);
}

/**
 * Sync top-right badges, bottom action bars, and the optional top-right
 * "? Guide" Canvas HUD button for every card on `canvas`.
 */
export function syncCanvasCardBadges(canvas: Canvas | null | undefined): void {
	if (!canvas) return;
	for (const node of iterateCanvasNodes(canvas)) {
		renderBadgeOnNode(node);
	}
	syncCanvasGuideButton(canvas);
}

export function ensureCanvasHud(canvas: Canvas): HTMLElement | null {
	const wrapper = canvas?.wrapperEl;
	if (!wrapper) return null;
	let hud = wrapper.querySelector(`:scope > .${HUD_CLASS}`) as HTMLElement | null;
	if (!hud) {
		hud = document.createElement("div");
		hud.className = HUD_CLASS;
		wrapper.appendChild(hud);
	}
	return hud;
}

export function syncCanvasGuideButton(canvas: Canvas | null | undefined): void {
	if (!canvas?.wrapperEl) return;
	const settings = activeContext?.getSettings();
	const showGuide = settings ? settings.showCanvasHelpButton : true;
	const hud = ensureCanvasHud(canvas);
	if (!hud) return;

	const existing = hud.querySelector(
		`:scope > .${GUIDE_BTN_CLASS}`
	) as HTMLButtonElement | null;

	if (!showGuide || !activeContext?.onOpenGuide) {
		if (existing) existing.remove();
		return;
	}

	if (existing) return;
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = GUIDE_BTN_CLASS;
	btn.textContent = "? Guide";
	btn.title = "Open Augmented Canvas Quick Guide (Socratic Tutor, Importer & Margin Critic)";
	btn.addEventListener("click", (ev) => {
		ev.preventDefault();
		ev.stopPropagation();
		activeContext?.onOpenGuide?.();
	});
	hud.appendChild(btn);
}

export function syncAllOpenCanvasesDecorations(plugin: Plugin): void {
	const leaves = plugin.app.workspace.getLeavesOfType("canvas");
	for (const leaf of leaves) {
		const canvas = (leaf.view as any)?.canvas as Canvas | undefined;
		if (canvas) syncCanvasCardBadges(canvas);
	}
}

/**
 * Keep top-right card badges and bottom action buttons synced whenever
 * canvases open, reload, import data, or add nodes.
 */
export function installCanvasBadgeSync(plugin: Plugin): void {
	let patchedCanvasProto = false;

	const attachAndSync = () => {
		const leaves = plugin.app.workspace.getLeavesOfType("canvas");
		for (const leaf of leaves) {
			const canvas = (leaf.view as any)?.canvas as Canvas | undefined;
			if (!canvas) continue;
			syncCanvasCardBadges(canvas);

			if (!patchedCanvasProto && canvas.constructor?.prototype) {
				patchedCanvasProto = true;
				const uninstaller = around(canvas.constructor.prototype, {
					addNode(next: any) {
						return function (this: Canvas, node: CanvasNode, ...args: any[]) {
							const res = next.call(this, node, ...args);
							window.setTimeout(() => renderBadgeOnNode(node), 0);
							return res;
						};
					},
					importData(next: any) {
						return function (this: Canvas, ...args: any[]) {
							const res = next.apply(this, args);
							window.setTimeout(() => syncCanvasCardBadges(this), 0);
							return res;
						};
					},
				});
				plugin.register(uninstaller);
			}
		}
	};

	plugin.app.workspace.onLayoutReady(() => {
		attachAndSync();
		plugin.registerEvent(
			plugin.app.workspace.on("layout-change", () => {
				window.setTimeout(attachAndSync, 30);
			})
		);
		plugin.registerEvent(
			plugin.app.workspace.on("active-leaf-change", () => {
				window.setTimeout(attachAndSync, 30);
			})
		);
	});
}
