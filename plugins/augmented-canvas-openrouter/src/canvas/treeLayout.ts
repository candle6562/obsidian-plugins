// Pure, dependency-free deterministic tree layout for Obsidian Canvas.
// Guarantees zero bounding-box overlaps for arbitrary trees and forests,
// and computes collision-free positions for incremental live branching.

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutNodeSpec {
	id: string;
	text: string;
	width?: number;
	height?: number;
	color?: string;
	role?: "user" | "assistant";
	edgeLabel?: string;
	meta?: Record<string, unknown>;
	children?: LayoutNodeSpec[];
}

export interface PositionedNode {
	id: string;
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
	color?: string;
	role?: "user" | "assistant";
	meta?: Record<string, unknown>;
}

export interface PositionedEdge {
	id: string;
	fromNode: string;
	toNode: string;
	fromSide: "top" | "bottom" | "left" | "right";
	toSide: "top" | "bottom" | "left" | "right";
	label?: string;
}

export interface TreeLayoutOptions {
	originX?: number;
	originY?: number;
	defaultWidth?: number;
	horizontalGap?: number;
	verticalGap?: number;
	labeledVerticalGap?: number;
	forestGap?: number;
	maxHeight?: number;
}

export interface TreeLayoutResult {
	nodes: PositionedNode[];
	edges: PositionedEdge[];
	bounds: Rect;
}

const DEFAULT_WIDTH = 420;
const MIN_HEIGHT = 110;
const MAX_HEIGHT = 560;
const LINE_HEIGHT = 24;
const PADDING_Y = 44;
const CHAR_WIDTH_PX = 7.2;

/**
 * Estimate a sensible card height in pixels from markdown text and card width.
 * Accounts for explicit line breaks, headings, code blocks, and wrapped lines.
 */
export function calcCardHeight(
	text: string,
	width = DEFAULT_WIDTH,
	maxHeight = MAX_HEIGHT
): number {
	const usableWidth = Math.max(160, width - 36);
	const charsPerLine = Math.max(20, Math.floor(usableWidth / CHAR_WIDTH_PX));
	const rawLines = String(text || "").split(/\r?\n/);

	let visualLines = 0;
	for (const line of rawLines) {
		if (!line.length) {
			visualLines += 0.6;
			continue;
		}
		const wrapped = Math.max(1, Math.ceil(line.length / charsPerLine));
		// Headings take slightly more vertical room.
		const extra = /^#{1,3}\s/.test(line) ? 0.4 : 0;
		visualLines += wrapped + extra;
	}

	const estimated = Math.round(PADDING_Y + visualLines * LINE_HEIGHT);
	return Math.max(MIN_HEIGHT, Math.min(maxHeight, estimated));
}

export function rectsOverlap(a: Rect, b: Rect, padding = 0): boolean {
	return (
		a.x - padding < b.x + b.width &&
		a.x + a.width + padding > b.x &&
		a.y - padding < b.y + b.height &&
		a.y + a.height + padding > b.y
	);
}

interface MeasuredNode {
	spec: LayoutNodeSpec;
	width: number;
	height: number;
	subtreeWidth: number;
	children: MeasuredNode[];
}

function measureTree(
	spec: LayoutNodeSpec,
	defaultWidth: number,
	horizontalGap: number,
	maxHeight: number
): MeasuredNode {
	const width = spec.width ?? defaultWidth;
	const height = spec.height ?? calcCardHeight(spec.text, width, maxHeight);
	const children = (spec.children || []).map((child) =>
		measureTree(child, defaultWidth, horizontalGap, maxHeight)
	);

	const childrenSpan =
		children.length > 0
			? children.reduce((sum, c) => sum + c.subtreeWidth, 0) +
			  horizontalGap * (children.length - 1)
			: 0;

	return {
		spec,
		width,
		height,
		subtreeWidth: Math.max(width, childrenSpan),
		children,
	};
}

/**
 * Lay out one or more root trees top-down without any overlapping bounding boxes.
 */
export function computeTreeLayout(
	roots: LayoutNodeSpec | LayoutNodeSpec[],
	options: TreeLayoutOptions = {}
): TreeLayoutResult {
	const rootList = Array.isArray(roots) ? roots : [roots];
	if (rootList.length === 0) {
		return {
			nodes: [],
			edges: [],
			bounds: {
				x: options.originX ?? 0,
				y: options.originY ?? 0,
				width: 0,
				height: 0,
			},
		};
	}

	const originX = options.originX ?? 0;
	const originY = options.originY ?? 0;
	const defaultWidth = options.defaultWidth ?? DEFAULT_WIDTH;
	const horizontalGap = options.horizontalGap ?? 64;
	const verticalGap = options.verticalGap ?? 84;
	const labeledVerticalGap = options.labeledVerticalGap ?? 116;
	const forestGap = options.forestGap ?? 120;
	const maxHeight = options.maxHeight ?? MAX_HEIGHT;

	const measuredRoots = rootList.map((r) =>
		measureTree(r, defaultWidth, horizontalGap, maxHeight)
	);

	const nodes: PositionedNode[] = [];
	const edges: PositionedEdge[] = [];
	let edgeCounter = 0;

	const place = (m: MeasuredNode, slotLeftX: number, topY: number) => {
		const nodeX = Math.round(slotLeftX + (m.subtreeWidth - m.width) / 2);
		const nodeY = Math.round(topY);

		nodes.push({
			id: m.spec.id,
			text: m.spec.text,
			x: nodeX,
			y: nodeY,
			width: m.width,
			height: m.height,
			color: m.spec.color,
			role: m.spec.role,
			meta: m.spec.meta,
		});

		if (m.children.length === 0) return;

		const totalChildrenSpan =
			m.children.reduce((sum, c) => sum + c.subtreeWidth, 0) +
			horizontalGap * (m.children.length - 1);
		let cursorX = slotLeftX + (m.subtreeWidth - totalChildrenSpan) / 2;

		const hasAnyEdgeLabel = m.children.some((c) => Boolean(c.spec.edgeLabel?.trim()));
		const childTopY = nodeY + m.height + (hasAnyEdgeLabel ? labeledVerticalGap : verticalGap);

		for (const child of m.children) {
			edgeCounter += 1;
			edges.push({
				id: `edge-${m.spec.id}-${child.spec.id}-${edgeCounter}`,
				fromNode: m.spec.id,
				toNode: child.spec.id,
				fromSide: "bottom",
				toSide: "top",
				label: child.spec.edgeLabel?.trim() || undefined,
			});
			place(child, cursorX, childTopY);
			cursorX += child.subtreeWidth + horizontalGap;
		}
	};

	const totalForestWidth =
		measuredRoots.reduce((sum, r) => sum + r.subtreeWidth, 0) +
		forestGap * (measuredRoots.length - 1);
	let rootCursorX = originX - totalForestWidth / 2;

	for (const root of measuredRoots) {
		place(root, rootCursorX, originY);
		rootCursorX += root.subtreeWidth + forestGap;
	}

	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const n of nodes) {
		minX = Math.min(minX, n.x);
		minY = Math.min(minY, n.y);
		maxX = Math.max(maxX, n.x + n.width);
		maxY = Math.max(maxY, n.y + n.height);
	}

	return {
		nodes,
		edges,
		bounds: {
			x: minX,
			y: minY,
			width: maxX - minX,
			height: maxY - minY,
		},
	};
}

/**
 * Find a collision-free position for a single new child card below `parentRect`.
 * Tries directly beneath the parent first, then shifts rightward past collisions.
 */
export function findNonOverlappingChildPosition(
	existingRects: Rect[],
	parentRect: Rect,
	childSize: { width: number; height: number },
	options: {
		edgeLabel?: string;
		horizontalGap?: number;
		verticalGap?: number;
		labeledVerticalGap?: number;
	} = {}
): { x: number; y: number } {
	const horizontalGap = options.horizontalGap ?? 56;
	const verticalGap = options.verticalGap ?? 80;
	const labeledVerticalGap = options.labeledVerticalGap ?? 112;

	const y = Math.round(
		parentRect.y +
			parentRect.height +
			(options.edgeLabel?.trim() ? labeledVerticalGap : verticalGap)
	);
	let x = Math.round(parentRect.x + (parentRect.width - childSize.width) / 2);

	const padding = 20;
	for (let attempt = 0; attempt < 100; attempt++) {
		const candidate: Rect = { x, y, width: childSize.width, height: childSize.height };
		const hit = existingRects.find((rect) => rectsOverlap(candidate, rect, padding));
		if (!hit) return { x, y };
		x = Math.round(hit.x + hit.width + horizontalGap);
	}

	return { x, y };
}

/**
 * Find a collision-free position to the left or right of `anchorRect`
 * (used for Red Misconception side-nodes, Tangent forks, Live Margin Critic
 * cards, and Distilled Vault Notes).
 */
export function findSideCardPosition(
	existingRects: Rect[],
	anchorRect: Rect,
	cardSize: { width: number; height: number },
	side: "right" | "left" = "right",
	horizontalGap = 96
): { x: number; y: number } {
	const baseX =
		side === "right"
			? Math.round(anchorRect.x + anchorRect.width + horizontalGap)
			: Math.round(anchorRect.x - horizontalGap - cardSize.width);
	let y = Math.round(anchorRect.y);

	const padding = 20;
	for (let attempt = 0; attempt < 80; attempt++) {
		const candidate: Rect = { x: baseX, y, width: cardSize.width, height: cardSize.height };
		const hit = existingRects.find((rect) => rectsOverlap(candidate, rect, padding));
		if (!hit) return { x: baseX, y };
		y = Math.round(hit.y + hit.height + 44);
	}

	return { x: baseX, y };
}

/**
 * Compute an origin point for placing a newly generated board on a canvas
 * without colliding with any existing cards.
 */
export function findClearCanvasOrigin(
	existingRects: Rect[],
	fallbackCenter: { x: number; y: number },
	margin = 160
): { x: number; y: number } {
	if (existingRects.length === 0) {
		return { x: Math.round(fallbackCenter.x), y: Math.round(fallbackCenter.y) };
	}
	let maxY = -Infinity;
	let minX = Infinity;
	let maxX = -Infinity;
	for (const r of existingRects) {
		minX = Math.min(minX, r.x);
		maxX = Math.max(maxX, r.x + r.width);
		maxY = Math.max(maxY, r.y + r.height);
	}
	return {
		x: Math.round((minX + maxX) / 2),
		y: Math.round(maxY + margin),
	};
}
