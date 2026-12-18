// Materializes pure TreeLayoutResult plans and single collision-free child
// cards onto an Obsidian Canvas, handling Obsidian's runtime Map/Array quirks.

import type { Canvas, CanvasNode } from "../obsidian/canvas-internal";
import { randomHexString } from "../utils";
import {
	calcCardHeight,
	findClearCanvasOrigin,
	findNonOverlappingChildPosition,
	findSideCardPosition,
	type Rect,
	type TreeLayoutResult,
} from "./treeLayout.ts";
import type { TFile } from "obsidian";
import { renderBadgeOnNode, syncCanvasCardBadges } from "./badgeDom";

export function getExistingNodeRects(canvas: Canvas): Rect[] {
	const data = canvas.getData?.();
	const rawNodes = Array.isArray(data?.nodes) ? data.nodes : [];
	return rawNodes
		.filter(
			(n: any) =>
				typeof n?.x === "number" &&
				typeof n?.y === "number" &&
				typeof n?.width === "number" &&
				typeof n?.height === "number"
		)
		.map((n: any) => ({
			x: n.x,
			y: n.y,
			width: n.width,
			height: n.height,
		}));
}

export function findCanvasNodeById(
	canvas: Canvas,
	id: string
): CanvasNode | undefined {
	if (!canvas || !id) return undefined;
	const nodesCollection: any = canvas.nodes;
	if (nodesCollection && typeof nodesCollection.get === "function") {
		return nodesCollection.get(id);
	}
	if (Array.isArray(nodesCollection)) {
		return nodesCollection.find((n: CanvasNode) => n.id === id);
	}
	if (nodesCollection && typeof nodesCollection[Symbol.iterator] === "function") {
		for (const item of nodesCollection) {
			const node = Array.isArray(item) ? item[1] : item;
			if (node?.id === id) return node;
		}
	}
	return undefined;
}

export function getCanvasViewportCenter(canvas: Canvas): { x: number; y: number } {
	const c = canvas as any;
	return {
		x: typeof c?.x === "number" ? c.x : 0,
		y: typeof c?.y === "number" ? c.y : 0,
	};
}

export function getClearOriginForCanvas(canvas: Canvas): { x: number; y: number } {
	return findClearCanvasOrigin(
		getExistingNodeRects(canvas),
		getCanvasViewportCenter(canvas)
	);
}

export interface MaterializedTree {
	idMap: Map<string, string>; // layout id -> real CanvasNode id
	nodesByLayoutId: Map<string, CanvasNode>;
}

/**
 * Create all nodes and edges from a TreeLayoutResult in one clean batch.
 */
export async function materializeTreeOnCanvas(
	canvas: Canvas,
	layout: TreeLayoutResult
): Promise<MaterializedTree> {
	const idMap = new Map<string, string>();
	const nodesByLayoutId = new Map<string, CanvasNode>();

	for (const spec of layout.nodes) {
		const created = canvas.createTextNode({
			pos: { x: spec.x, y: spec.y },
			size: { width: spec.width, height: spec.height },
			text: spec.text,
			focus: false,
		});

		const extraData: Record<string, unknown> = {
			...(spec.meta || {}),
		};
		if (spec.color) extraData.color = spec.color;
		if (spec.role) extraData.chat_role = spec.role;
		if (Object.keys(extraData).length > 0) {
			created.setData(extraData as any);
		}

		canvas.addNode(created);
		renderBadgeOnNode(created);
		idMap.set(spec.id, created.id);
		nodesByLayoutId.set(spec.id, created);
	}

	if (layout.edges.length > 0) {
		const data = canvas.getData();
		const newEdges = layout.edges
			.map((edge) => {
				const fromId = idMap.get(edge.fromNode);
				const toId = idMap.get(edge.toNode);
				if (!fromId || !toId) return null;
				return {
					id: randomHexString(16),
					fromNode: fromId,
					fromSide: edge.fromSide,
					toNode: toId,
					toSide: edge.toSide,
					label: edge.label,
					isGenerated: true,
				};
			})
			.filter(Boolean);

		canvas.importData({
			nodes: data.nodes,
			edges: [...data.edges, ...(newEdges as object[])],
		});
	}

	await canvas.requestFrame();
	syncCanvasCardBadges(canvas);
	await canvas.requestSave();

	return { idMap, nodesByLayoutId };
}

/**
 * Create a single non-overlapping child card below `parentNode` and connect
 * them with a labeled edge.
 */
export async function createChildCardOnCanvas(
	canvas: Canvas,
	parentNode: CanvasNode,
	options: {
		text: string;
		width?: number;
		height?: number;
		color?: string;
		role?: "user" | "assistant";
		edgeLabel?: string;
		meta?: Record<string, unknown>;
		focus?: boolean;
		selectAndEdit?: boolean;
	}
): Promise<CanvasNode> {
	const width = options.width ?? Math.max(380, Math.min(480, parentNode.width || 420));
	const height = options.height ?? calcCardHeight(options.text, width);

	const pos = findNonOverlappingChildPosition(
		getExistingNodeRects(canvas),
		{
			x: parentNode.x,
			y: parentNode.y,
			width: parentNode.width,
			height: parentNode.height,
		},
		{ width, height },
		{ edgeLabel: options.edgeLabel }
	);

	const created = canvas.createTextNode({
		pos,
		size: { width, height },
		text: options.text,
		focus: Boolean(options.focus),
	});

	const extraData: Record<string, unknown> = {
		...(options.meta || {}),
	};
	if (options.color) extraData.color = options.color;
	if (options.role) extraData.chat_role = options.role;
	if (Object.keys(extraData).length > 0) {
		created.setData(extraData as any);
	}

	canvas.addNode(created);

	const data = canvas.getData();
	canvas.importData({
		nodes: data.nodes,
		edges: [
			...data.edges,
			{
				id: randomHexString(16),
				fromNode: parentNode.id,
				fromSide: "bottom",
				toNode: created.id,
				toSide: "top",
				label: options.edgeLabel?.trim() || undefined,
				isGenerated: true,
			},
		],
	});

	if (options.selectAndEdit) {
		canvas.deselectAll();
		canvas.selectOnly(created, true);
	}

	await canvas.requestFrame();
	renderBadgeOnNode(created);
	await canvas.requestSave();
	return created;
}

/**
 * Create a collision-free side card to the left or right of `anchorNode`
 * (used for Red Misconceptions, Tangent forks, and Margin Critic commentary).
 */
export async function createSideCardOnCanvas(
	canvas: Canvas,
	anchorNode: CanvasNode,
	options: {
		text: string;
		side?: "right" | "left";
		width?: number;
		height?: number;
		color?: string;
		role?: "user" | "assistant";
		edgeLabel?: string;
		meta?: Record<string, unknown>;
		focus?: boolean;
		selectAndEdit?: boolean;
	}
): Promise<CanvasNode> {
	const side = options.side ?? "right";
	const width = options.width ?? 380;
	const height = options.height ?? Math.max(150, calcCardHeight(options.text, width) + 38);

	const pos = findSideCardPosition(
		getExistingNodeRects(canvas),
		{
			x: anchorNode.x,
			y: anchorNode.y,
			width: anchorNode.width,
			height: anchorNode.height,
		},
		{ width, height },
		side
	);

	const created = canvas.createTextNode({
		pos,
		size: { width, height },
		text: options.text,
		focus: Boolean(options.focus),
	});

	const extraData: Record<string, unknown> = {
		...(options.meta || {}),
	};
	if (options.color) extraData.color = options.color;
	if (options.role) extraData.chat_role = options.role;
	if (Object.keys(extraData).length > 0) {
		created.setData(extraData as any);
	}

	canvas.addNode(created);

	const data = canvas.getData();
	canvas.importData({
		nodes: data.nodes,
		edges: [
			...data.edges,
			{
				id: randomHexString(16),
				fromNode: anchorNode.id,
				fromSide: side === "right" ? "right" : "left",
				toNode: created.id,
				toSide: side === "right" ? "left" : "right",
				label: options.edgeLabel?.trim() || undefined,
				isGenerated: true,
			},
		],
	});

	if (options.selectAndEdit) {
		canvas.deselectAll();
		canvas.selectOnly(created, true);
	}

	await canvas.requestFrame();
	renderBadgeOnNode(created);
	await canvas.requestSave();
	return created;
}

/**
 * Create a collision-free Obsidian File node (e.g. a distilled vault note)
 * linked to the right of `anchorNode`.
 */
export async function createFileSideCardOnCanvas(
	canvas: Canvas,
	anchorNode: CanvasNode,
	file: TFile,
	options: {
		edgeLabel?: string;
		color?: string;
		meta?: Record<string, unknown>;
	} = {}
): Promise<CanvasNode> {
	const width = 380;
	const height = 460;
	const pos = findSideCardPosition(
		getExistingNodeRects(canvas),
		{
			x: anchorNode.x,
			y: anchorNode.y,
			width: anchorNode.width,
			height: anchorNode.height,
		},
		{ width, height },
		"right"
	);

	const created: CanvasNode = (canvas as any).createFileNode({
		file,
		pos,
		size: { width, height },
		focus: false,
	});

	const extraData: Record<string, unknown> = {
		...(options.meta || {}),
	};
	if (options.color) extraData.color = options.color;
	if (Object.keys(extraData).length > 0) {
		created.setData(extraData as any);
	}

	canvas.addNode(created);

	const data = canvas.getData();
	canvas.importData({
		nodes: data.nodes,
		edges: [
			...data.edges,
			{
				id: randomHexString(16),
				fromNode: anchorNode.id,
				fromSide: "right",
				toNode: created.id,
				toSide: "left",
				label: options.edgeLabel?.trim() || undefined,
				isGenerated: true,
			},
		],
	});

	await canvas.requestFrame();
	renderBadgeOnNode(created);
	await canvas.requestSave();
	return created;
}
