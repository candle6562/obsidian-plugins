// Socratic Tutor + deterministic Canvas tree layout tests, including an
// end-to-end sandbox simulation against a local mock OpenRouter HTTP server.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
	calcCardHeight,
	computeTreeLayout,
	findClearCanvasOrigin,
	findNonOverlappingChildPosition,
	rectsOverlap,
	type LayoutNodeSpec,
} from "../src/canvas/treeLayout.ts";
import {
	createInitialSessionState,
	formatSaveStateBlock,
	formatSkillMapCard,
	formatSubskillCard,
	isSocraticHubText,
	masteryToCanvasColor,
	parseSaveStateBlock,
	parseSkillMapCard,
	renderSkillMap,
} from "../src/socratic/state.ts";
import {
	applyTurnUpdate,
	buildDiagnosticStartMessages,
	buildTutorTurnMessages,
	parseSocraticTurnResponse,
} from "../src/socratic/protocol.ts";
import { createOpenRouterClient } from "../src/llm/openrouterClient.ts";
import { PreviewGate } from "../src/privacy/preview.ts";
import {
	badgeForImportedNode,
	badgeForMarginCritic,
	badgeForSocraticHub,
	badgeForSubskill,
	badgeForTutorTurn,
	badgeForUserAnswer,
	normalizeCardBadge,
} from "../src/canvas/cardBadges.ts";
import { readPlugin } from "./helpers.ts";

function assertZeroOverlaps(
	nodes: Array<{ id: string; x: number; y: number; width: number; height: number }>
) {
	for (let i = 0; i < nodes.length; i++) {
		for (let j = i + 1; j < nodes.length; j++) {
			assert.equal(
				rectsOverlap(nodes[i], nodes[j], 0),
				false,
				`Nodes ${nodes[i].id} and ${nodes[j].id} overlap`
			);
		}
	}
}

test("layout: asymmetric multi-level tree has zero overlapping cards", () => {
	const tree: LayoutNodeSpec = {
		id: "root",
		text: "Root Skill Map\n\nLonger summary paragraph for Raft consensus.",
		width: 600,
		children: [
			{
				id: "b1",
				text: "Leader Election",
				edgeLabel: "Level 2/5",
				children: [
					{ id: "b1-1", text: "Split vote timeout", edgeLabel: "Probe" },
					{
						id: "b1-2",
						text: "Randomized election timeout prevents livelock",
						children: [
							{ id: "b1-2-1", text: "Edge case: network partition" },
							{ id: "b1-2-2", text: "Term number bump" },
						],
					},
				],
			},
			{
				id: "b2",
				text: "Log Replication",
				edgeLabel: "Level 1/5",
				children: [{ id: "b2-1", text: "AppendEntries consistency check" }],
			},
			{
				id: "b3",
				text: "Safety & Commit Rules",
				edgeLabel: "Level 0/5",
				children: [
					{ id: "b3-1", text: "Figure 8 bug" },
					{ id: "b3-2", text: "Never commit old term directly" },
					{ id: "b3-3", text: "Election restriction" },
				],
			},
		],
	};

	const result = computeTreeLayout(tree, { originX: 500, originY: 100 });
	assert.equal(result.nodes.length, 12);
	assert.equal(result.edges.length, 11);
	assertZeroOverlaps(result.nodes);
	assert.ok(result.bounds.width > 1200);
	assert.ok(result.bounds.height > 400);
});

test("layout: incremental child positioning avoids existing cards", () => {
	const parent = { x: 100, y: 100, width: 400, height: 150 };
	const existing = [
		parent,
		{ x: 100, y: 330, width: 400, height: 160 },
		{ x: 556, y: 330, width: 400, height: 160 },
	];

	const pos = findNonOverlappingChildPosition(existing, parent, {
		width: 400,
		height: 160,
	});
	const placed = { ...pos, width: 400, height: 160 };
	for (const r of existing) {
		assert.equal(rectsOverlap(placed, r, 0), false);
	}
	assert.ok(pos.x > 950);

	const clear = findClearCanvasOrigin(existing, { x: 0, y: 0 });
	assert.ok(clear.y > 490);
	assert.ok(calcCardHeight("Line 1\nLine 2\nLine 3\nLine 4", 400) >= 110);
});

test("socratic state: ASCII skill map uses Jane Street bars, markers, and colors", () => {
	const state = createInitialSessionState("Raft Consensus", 5);
	state.phase = "teaching";
	state.currentSubskillId = "log-replication";
	state.subskills = [
		{ id: "leader-election", name: "Leader Election", level: 4, checksPassed: 2, misconceptions: [] },
		{ id: "log-replication", name: "Log Replication", level: 2, checksPassed: 1, misconceptions: ["Assumed uncommitted logs overwrite"] },
		{ id: "safety", name: "Safety Invariants", level: 5, checksPassed: 3, misconceptions: [] },
	];

	const ascii = renderSkillMap(state);
	assert.match(ascii, /Topic: Raft Consensus/);
	assert.match(ascii, /overall: .* 73%/);
	assert.ok(ascii.includes("\u2588") && ascii.includes("\u2591"));
	assert.match(ascii, /Leader Election.*4\/5\s+\* independent/);
	assert.match(ascii, /Log Replication.*2\/5\s+<- current focus/);
	assert.match(ascii, /Safety Invariants.*5\/5\s+\* mastery/);

	assert.equal(masteryToCanvasColor(0), undefined);
	assert.equal(masteryToCanvasColor(1), "1");
	assert.equal(masteryToCanvasColor(2), "2");
	assert.equal(masteryToCanvasColor(3), "3");
	assert.equal(masteryToCanvasColor(4), "5");
	assert.equal(masteryToCanvasColor(5), "4");
});

test("socratic state: Skill Map card and save-state block round-trip cleanly", () => {
	const state = createInitialSessionState("TCP Congestion Control", 4);
	state.phase = "teaching";
	state.diagnosticCount = 4;
	state.currentSubskillId = "aimd";
	state.misconceptions = ["Confused flow control rwnd with cwnd"];
	state.subskills = [
		{ id: "slow-start", name: "Slow Start", level: 3, checksPassed: 1, misconceptions: [], branchNodeId: "canvas-node-1" },
		{ id: "aimd", name: "AIMD", level: 1, checksPassed: 0, misconceptions: ["Linear drop instead of halving"], branchNodeId: "canvas-node-2" },
	];

	const cardText = formatSkillMapCard(state);
	assert.equal(isSocraticHubText(cardText), true);
	const restored = parseSkillMapCard(cardText);
	assert.deepEqual(restored, state);

	const subCard = formatSubskillCard(state.subskills[1], true, 4);
	assert.match(subCard, /AIMD/);
	assert.match(subCard, /Current focus/);
	assert.match(subCard, /Linear drop instead of halving/);

	// Portable save-state strips Canvas-internal branchNodeId and round-trips cleanly.
	const exported = formatSaveStateBlock(state);
	assert.match(exported, /^resume from:/);
	const resumed = parseSaveStateBlock(exported);
	assert.ok(resumed);
	assert.equal(resumed.topic, "TCP Congestion Control");
	assert.equal(resumed.subskills.length, 2);
	assert.equal(resumed.subskills[0].branchNodeId, undefined);
	assert.equal(resumed.subskills[1].level, 1);
});

test("socratic state: resumes directly from a plain Jane Street CLI ASCII skill map", () => {
	const cliPaste = `
resume from:
Topic: B-Trees                          overall: ████░░░░░░ 40%
-----------------------------------------------------------------
Node splitting            [████████..]  4/5  * independent
Range scans               [████......]  2/5  <- current focus
Write amplification       [..........]  0/5
-----------------------------------------------------------------
`;
	const resumed = parseSaveStateBlock(cliPaste);
	assert.ok(resumed);
	assert.equal(resumed.topic, "B-Trees");
	assert.equal(resumed.phase, "teaching");
	assert.equal(resumed.subskills.length, 3);
	assert.equal(resumed.subskills[0].level, 4);
	assert.equal(resumed.subskills[1].level, 2);
	assert.equal(resumed.currentSubskillId, resumed.subskills[1].id);
});

test("socratic protocol: enforces strict level-up cap and no level-up on just-tell-me", () => {
	const prev = createInitialSessionState("SQL MVCC", 4);
	prev.phase = "teaching";
	prev.diagnosticCount = 3;
	prev.currentSubskillId = "snapshots";
	prev.subskills = [
		{ id: "snapshots", name: "Snapshots", level: 1, checksPassed: 0, misconceptions: [], branchNodeId: "node-snap" },
		{ id: "vacuum", name: "Vacuum & Bloat", level: 2, checksPassed: 1, misconceptions: [], branchNodeId: "node-vac" },
	];

	// 1) "just-tell-me" must NEVER raise a subskill level even if the LLM tries.
	const tellTurn = parseSocraticTurnResponse("", {
		reply: "A snapshot freezes active transaction IDs. Now: what happens if tx 105 commits after tx 102 starts?",
		phase: "teaching",
		focusSubskillId: "snapshots",
		spawnBranches: false,
		subskills: [
			{ id: "snapshots", name: "Snapshots", level: 3, checksPassed: 2 },
			{ id: "vacuum", name: "Vacuum & Bloat", level: 2, checksPassed: 1 },
		],
	});
	const afterTell = applyTurnUpdate(prev, tellTurn, "just-tell-me");
	assert.equal(afterTell.nextState.subskills[0].level, 1);
	assert.equal(afterTell.nextState.subskills[0].branchNodeId, "node-snap");
	assert.deepEqual(afterTell.leveledUpSubskills, []);

	// 2) Active teaching caps any single-turn jump to +1 and blocks premature completion.
	const jumpTurn = parseSocraticTurnResponse("", {
		reply: "Correct! Next question...",
		phase: "completed",
		focusSubskillId: "snapshots",
		spawnBranches: false,
		newMisconception: "Thought read-committed holds one snapshot for the whole tx",
		subskills: [
			{ id: "snapshots", name: "Snapshots", level: 5, checksPassed: 2 },
			{ id: "vacuum", name: "Vacuum & Bloat", level: 2, checksPassed: 1 },
		],
	});
	const afterJump = applyTurnUpdate(prev, jumpTurn, "answer");
	assert.equal(afterJump.nextState.subskills[0].level, 2); // capped at +1
	assert.equal(afterJump.nextState.phase, "teaching"); // not all >= targetLevel
	assert.deepEqual(afterJump.leveledUpSubskills, ["Snapshots"]);
	assert.equal(afterJump.nextState.misconceptions.length, 1);
});

test("socratic protocol: parses fenced JSON and gracefully falls back on plain text", () => {
	const fenced = 'Here you go:\n```json\n{"reply":"Why does split-brain happen?","phase":"diagnostic","spawnBranches":false,"edgeLabel":"Diagnostic 2"}\n```';
	const parsed = parseSocraticTurnResponse(fenced);
	assert.equal(parsed.reply, "Why does split-brain happen?");
	assert.equal(parsed.phase, "diagnostic");
	assert.equal(parsed.edgeLabel, "Diagnostic 2");

	const plain = parseSocraticTurnResponse("Just a plain Socratic question?");
	assert.equal(plain.reply, "Just a plain Socratic question?");
	assert.equal(plain.spawnBranches, false);
});

test("socratic sandbox e2e: full diagnostic -> branch fan-out -> level-up over mock OpenRouter HTTP", async () => {
	let requestCount = 0;
	const cannedReplies = [
		// Turn 1: diagnostic Q1
		{
			reply: "Before we dive into Raft, I'll ask 3 quick diagnostic questions. Q1: In a 5-node cluster, what is the minimum number of nodes needed to elect a leader, and why?",
			phase: "diagnostic",
			edgeLabel: "Diagnostic 1/3",
			spawnBranches: false,
			subskills: [
				{ id: "quorum", name: "Quorums & Split Brain", level: 0 },
				{ id: "log-rep", name: "Log Replication", level: 0 },
				{ id: "safety", name: "Commit Safety", level: 0 },
			],
		},
		// Turn 2: placement complete -> transition to teaching & spawnBranches=true
		{
			reply: "Placement complete: you're solid on quorums (3/5) but shaky on commit safety (1/5). Let's start with Commit Safety: why can't a new leader immediately commit an entry from an older term just because it's replicated on a majority?",
			phase: "teaching",
			edgeLabel: "Placement -> Teach",
			focusSubskillId: "safety",
			spawnBranches: true,
			subskills: [
				{ id: "quorum", name: "Quorums & Split Brain", level: 3, checksPassed: 1 },
				{ id: "log-rep", name: "Log Replication", level: 2, checksPassed: 0 },
				{ id: "safety", name: "Commit Safety", level: 1, checksPassed: 0 },
			],
		},
		// Turn 3: user nails edge case -> level up safety 1 -> 2
		{
			reply: "Sharp — that's the Figure 8 scenario. Now devil's advocate: once the leader commits a current-term entry, why does that indirectly commit the older-term entry too?",
			phase: "teaching",
			edgeLabel: "Devil's advocate",
			focusSubskillId: "safety",
			spawnBranches: false,
			coveredNote: "Explained why old-term majority entries can still be overwritten",
			subskills: [
				{ id: "quorum", name: "Quorums & Split Brain", level: 3, checksPassed: 1 },
				{ id: "log-rep", name: "Log Replication", level: 2, checksPassed: 0 },
				{ id: "safety", name: "Commit Safety", level: 2, checksPassed: 1 },
			],
		},
	];

	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const parsed = JSON.parse(body);
			assert.equal(parsed.response_format?.type, "json_object");
			const payload = cannedReplies[Math.min(requestCount, cannedReplies.length - 1)];
			requestCount += 1;
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					choices: [{ message: { content: JSON.stringify(payload) } }],
				})
			);
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as { port: number };
	const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

	try {
		const client = createOpenRouterClient({
			apiKey: "sk-or-v1-test-sandbox-key",
			baseUrl,
			model: "deepseek/deepseek-v4.1-flash-1214",
			requestUrl: async (spec) => {
				const r = await fetch(spec.url, {
					method: spec.method,
					headers: spec.headers,
					body: spec.body,
				});
				return { status: r.status, text: await r.text() };
			},
		});

		// Privacy control: cancelling preview sends ZERO requests.
		const cancelGate = new PreviewGate(() => false);
		let state = createInitialSessionState("Raft Consensus", 4);
		const startMsgs = buildDiagnosticStartMessages(state);
		const cancelled = await cancelGate.send(startMsgs, "test-model", async () => {
			await client.getResponse(startMsgs, { isJSON: true });
		});
		assert.equal(cancelled.sent, false);
		assert.equal(requestCount, 0);

		// Turn 1: Start diagnostic
		const r1 = await client.getResponse(startMsgs, { isJSON: true });
		const t1 = parseSocraticTurnResponse(r1.text, r1.json);
		const u1 = applyTurnUpdate(state, t1, "answer");
		state = u1.nextState;
		assert.equal(state.phase, "diagnostic");
		assert.equal(state.diagnosticCount, 1);
		assert.equal(u1.shouldSpawnBranches, false);

		// Turn 2: Answer diagnostic -> triggers branch fan-out!
		const m2 = buildTutorTurnMessages(
			state,
			[
				{ role: "assistant", content: t1.reply },
				{ role: "user", content: "3 nodes because any two majorities overlap." },
			],
			{ action: "answer" }
		);
		const r2 = await client.getResponse(m2, { isJSON: true });
		const t2 = parseSocraticTurnResponse(r2.text, r2.json);
		const u2 = applyTurnUpdate(state, t2, "answer");
		state = u2.nextState;
		assert.equal(state.phase, "teaching");
		assert.equal(u2.shouldSpawnBranches, true);
		assert.equal(state.currentSubskillId, "safety");
		assert.equal(state.subskills.length, 3);

		// Lay out the generated Skill Map + 3 subskill branches + Q1 and verify zero overlap!
		const layoutSpec: LayoutNodeSpec = {
			id: "hub",
			text: formatSkillMapCard(state),
			width: 640,
			children: state.subskills.map((s) => ({
				id: `sub-${s.id}`,
				text: formatSubskillCard(s, s.id === state.currentSubskillId, 4),
				width: 390,
				color: masteryToCanvasColor(s.level),
				edgeLabel: `Level ${s.level}/5`,
				children:
					s.id === state.currentSubskillId
						? [{ id: "q-safety-1", text: t2.reply, width: 420, edgeLabel: t2.edgeLabel }]
						: [],
			})),
		};
		const laidOut = computeTreeLayout(layoutSpec, { originX: 0, originY: 0 });
		assert.equal(laidOut.nodes.length, 5);
		assert.equal(laidOut.edges.length, 4);
		assertZeroOverlaps(laidOut.nodes);

		// Turn 3: Answer teaching question -> levels up Commit Safety from 1 to 2!
		const m3 = buildTutorTurnMessages(
			state,
			[
				{ role: "assistant", content: t2.reply },
				{ role: "user", content: "Because a future leader with a higher term could overwrite it before a current-term entry is committed." },
			],
			{ action: "answer" }
		);
		const r3 = await client.getResponse(m3, { isJSON: true });
		const t3 = parseSocraticTurnResponse(r3.text, r3.json);
		const u3 = applyTurnUpdate(state, t3, "answer");
		assert.deepEqual(u3.leveledUpSubskills, ["Commit Safety"]);
		assert.equal(u3.nextState.subskills.find((s) => s.id === "safety")?.level, 2);
		assert.equal(requestCount, 3);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("socratic wiring: canvasSocratic uses preview-gated pluginApi and plugin exposes commands", () => {
	const action = readPlugin("src/actions/socratic/canvasSocratic.ts");
	assert.match(action, /from "\.\.\/\.\.\/llm\/pluginApi\.ts"/);
	assert.doesNotMatch(action, /\bfetch\(|requestUrl\(/);

	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.match(plugin, /socratic-tutor-start/);
	assert.match(plugin, /socratic-tutor-advance/);
	assert.match(plugin, /socratic-tutor-reply-card/);
	assert.match(plugin, /socratic-tutor-spaced-review/);
	assert.match(plugin, /socratic-tutor-export-state/);
	assert.match(plugin, /installCanvasBadgeSync/);
});

test("card badges: Socratic, Margin Critic, and normalization produce clean top-right pills", () => {
	const state = createInitialSessionState("Raft Consensus", 4);
	assert.deepEqual(badgeForSocraticHub(state), {
		label: "Diagnostic · 0 asked",
		tone: "purple",
		title: "Socratic diagnostic placement in progress",
	});

	state.phase = "teaching";
	state.subskills = [
		{ id: "a", name: "Quorums", level: 5, checksPassed: 2, misconceptions: [] },
		{ id: "b", name: "Log Rep", level: 2, checksPassed: 0, misconceptions: [] },
		{ id: "c", name: "Safety", level: 1, checksPassed: 0, misconceptions: [] },
	];
	assert.match(badgeForSocraticHub(state).label, /^Teaching · 53%/);
	assert.equal(badgeForSubskill(state.subskills[0]).tone, "green");
	assert.equal(badgeForSubskill(state.subskills[0]).label, "5/5 · Mastery");
	assert.equal(badgeForSubskill(state.subskills[1], { isFocus: true }).label, "2/5 · Focus");
	assert.equal(badgeForSubskill(state.subskills[2], { isWeakest: true }).label, "1/5 · Weakest");

	assert.equal(badgeForTutorTurn({ hasMisconception: true }).tone, "red");
	assert.equal(badgeForTutorTurn({ action: "spaced-review" }).label, "Spaced Review");
	assert.equal(badgeForTutorTurn({ action: "just-tell-me" }).tone, "blue");
	assert.equal(badgeForUserAnswer().label, "My Answer");

	// Margin Critic presets ready for future live trigger cards
	assert.deepEqual(badgeForMarginCritic("silent"), {
		label: "✓ Checked · Silent",
		tone: "green",
		title: "Checked by Margin Critic — note looks solid",
	});
	assert.equal(badgeForMarginCritic("disagreement").label, "⚡ Disagreement spotted");
	assert.equal(badgeForMarginCritic("disagreement").tone, "yellow");
	assert.equal(badgeForMarginCritic("deepen").label, "+ Deeper angle");
	assert.equal(badgeForMarginCritic("deepen").tone, "purple");

	// Importer presets
	assert.equal(badgeForImportedNode("decision").label, "✓ Decision");
	assert.equal(badgeForImportedNode("misconception").tone, "red");

	// Normalization rejects junk and clamps oversized labels
	assert.equal(normalizeCardBadge(null), null);
	assert.equal(normalizeCardBadge({ label: "   ", tone: "red" }), null);
	const clamped = normalizeCardBadge({ label: "x".repeat(80), tone: "bogus" });
	assert.ok(clamped);
	assert.equal(clamped.label.length, 36);
	assert.equal(clamped.tone, "neutral");

	// CSS defines the top-right badge styles
	const css = readPlugin("styles.css");
	assert.match(css, /\.ac-card-badge/);
	assert.match(css, /\.ac-badge-yellow/);
	assert.match(css, /\.ac-badge-green/);
});
