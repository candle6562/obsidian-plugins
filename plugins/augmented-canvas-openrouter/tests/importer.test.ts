// Conversation-to-Canvas-Tree importer tests (transcript parsing, large-dump
// chunking, multi-chunk tree merging, deterministic layout, resumable Socratic
// board export, and full sandbox simulation over a local mock OpenRouter server).

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
	chunkTranscript,
	parseTranscript,
	type ParsedTurn,
} from "../src/importer/transcriptParser.ts";
import {
	buildCanvasBoardPlan,
	buildImportChunkMessages,
	mergeChunkTrees,
	parseGeneratedTreeResponse,
	type GeneratedConversationTree,
} from "../src/importer/conversationToTree.ts";
import { rectsOverlap } from "../src/canvas/treeLayout.ts";
import { isSocraticHubText, parseSkillMapCard } from "../src/socratic/state.ts";
import { createOpenRouterClient } from "../src/llm/openrouterClient.ts";
import { PreviewGate } from "../src/privacy/preview.ts";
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

test("importer parser: parses labeled transcripts (User/ChatGPT/Markdown/Tutor)", () => {
	const raw = `
## User
Teach me how TLS 1.3 handshakes work.

### Assistant
Before we start, what problem does Diffie-Hellman solve?

**You:** It lets two parties agree on a shared secret over an insecure channel.

Tutor: Right — now what stops an active attacker from sitting in the middle?
`;
	const turns = parseTranscript(raw);
	assert.equal(turns.length, 4);
	assert.deepEqual(
		turns.map((t) => t.speaker),
		["user", "assistant", "user", "assistant"]
	);
	assert.equal(turns[0].index, 1);
	assert.match(turns[0].content, /TLS 1\.3/);
	assert.match(turns[2].content, /shared secret/);
	assert.match(turns[3].content, /active attacker/);
});

test("importer parser: parses exported JSON message arrays and unstructured prose", () => {
	const jsonDump = JSON.stringify({
		messages: [
			{ role: "user", content: "Compare B-Trees and LSM-Trees." },
			{ role: "assistant", content: "LSM-Trees optimize write throughput via sequential appends." },
		],
	});
	const jsonTurns = parseTranscript(jsonDump);
	assert.equal(jsonTurns.length, 2);
	assert.equal(jsonTurns[0].speaker, "user");
	assert.equal(jsonTurns[1].speaker, "assistant");

	const prose = "First idea paragraph about caching.\n\nSecond paragraph about invalidation.\n\nThird paragraph about TTL jitter.";
	const proseTurns = parseTranscript(prose);
	assert.equal(proseTurns.length, 3);
	assert.equal(proseTurns[0].speaker, "unknown");
});

test("importer chunker: splits a large 40-turn conversation strictly on turn boundaries", () => {
	const lines: string[] = [];
	for (let i = 1; i <= 40; i++) {
		const speaker = i % 2 === 1 ? "User" : "Assistant";
		lines.push(`${speaker}: Turn ${i} — ` + "detailed discussion about distributed systems ".repeat(18));
	}
	const turns = parseTranscript(lines.join("\n\n"));
	assert.equal(turns.length, 40);

	const chunks = chunkTranscript(turns, 5000);
	assert.ok(chunks.length >= 4, `expected >= 4 chunks, got ${chunks.length}`);
	const flattened = chunks.flatMap((c) => c.turns);
	assert.equal(flattened.length, 40);
	assert.deepEqual(
		flattened.map((t) => t.index),
		Array.from({ length: 40 }, (_, i) => i + 1)
	);
	for (const chunk of chunks) {
		assert.ok(chunk.estimatedTokens > 0);
		assert.equal(chunk.totalChunks, chunks.length);
	}
});

test("importer chunker: slices a single giant turn cleanly without dropping text", () => {
	const giant: ParsedTurn[] = [
		{ index: 1, speaker: "user", speakerLabel: "User", content: "A".repeat(4200) },
	];
	const chunks = chunkTranscript(giant, 1500);
	assert.ok(chunks.length >= 3);
	const totalChars = chunks.reduce((sum, c) => sum + c.turns[0].content.length, 0);
	assert.equal(totalChars, 4200);
});

test("importer merge: combines matching branches across chunks with unique IDs", () => {
	const c1: GeneratedConversationTree = {
		topic: "Database Indexing",
		summary: "Covered B+Tree basics.",
		misconceptions: ["Indexes speed up all writes"],
		branches: [
			{
				id: "b-trees",
				title: "B+Trees",
				summary: "Balanced search trees.",
				kind: "branch",
				level: 2,
				sourceTurns: [1, 2],
				children: [{ id: "n1", title: "Page splits", summary: "Split when full", kind: "insight", sourceTurns: [2] }],
			},
		],
	};
	const c2: GeneratedConversationTree = {
		topic: "Database Indexing",
		summary: "Covered LSM and B+Tree leaf links.",
		misconceptions: ["Indexes speed up all writes", "LSM never needs compaction"],
		branches: [
			{
				id: "b-trees",
				title: "B+Trees",
				summary: "Leaf pointers accelerate range scans.",
				kind: "branch",
				level: 3,
				sourceTurns: [3, 4],
				children: [{ id: "n1", title: "Range scan leaf links", summary: "Sequential leaf traversal", kind: "insight", sourceTurns: [4] }],
			},
			{
				id: "lsm",
				title: "LSM-Trees",
				summary: "Memtable + SSTables + compaction.",
				kind: "branch",
				level: 1,
				sourceTurns: [5, 6],
				children: [],
			},
		],
	};

	const merged = mergeChunkTrees([c1, c2]);
	assert.equal(merged.branches.length, 2);
	assert.equal(merged.branches[0].level, 3);
	assert.equal(merged.branches[0].children?.length, 2);
	// Duplicate child ID "n1" across chunks must be disambiguated.
	const childIds = merged.branches[0].children!.map((c) => c.id);
	assert.notEqual(childIds[0], childIds[1]);
	assert.deepEqual(merged.branches[0].sourceTurns, [1, 2, 3, 4]);
	assert.equal(merged.misconceptions?.length, 2);
});

test("importer layout: topic-tree and resumable socratic-board both lay out with zero overlaps", () => {
	const turns: ParsedTurn[] = [
		{ index: 1, speaker: "user", speakerLabel: "User", content: "Explain QUIC vs TCP." },
		{ index: 2, speaker: "assistant", speakerLabel: "Assistant", content: "QUIC runs over UDP and avoids cross-stream head-of-line blocking." },
	];
	const turnsByIndex = new Map(turns.map((t) => [t.index, t]));

	const tree: GeneratedConversationTree = {
		topic: "QUIC vs TCP",
		summary: "Explored transport multiplexing and connection migration.",
		targetLevel: 4,
		misconceptions: ["Thought UDP means unreliable streams in QUIC"],
		branches: [
			{
				id: "hol",
				title: "Head-of-Line Blocking",
				summary: "Independent streams in QUIC prevent cross-stream stalls.",
				kind: "subskill",
				level: 3,
				sourceTurns: [1, 2],
				children: [
					{ id: "hol-1", title: "TCP byte stream", summary: "One lost packet stalls every HTTP/2 stream.", kind: "insight", sourceTurns: [2] },
					{ id: "hol-2", title: "UDP misconception", summary: "QUIC implements reliability per stream in user space.", kind: "misconception", sourceTurns: [2] },
				],
			},
			{
				id: "migration",
				title: "Connection Migration",
				summary: "Connection ID survives Wi-Fi to cellular switch.",
				kind: "subskill",
				level: 1,
				sourceTurns: [2],
				children: [
					{ id: "mig-1", title: "Next check", summary: "How does QUIC prevent an attacker from spoofing a new IP?", kind: "open-question", edgeLabel: "Next probe" },
				],
			},
		],
	};

	const topicPlan = buildCanvasBoardPlan(tree, {
		mode: "topic-tree",
		includeVerbatimExcerpts: true,
		turnsByIndex,
	});
	assert.equal(topicPlan.socraticState, undefined);
	assert.equal(topicPlan.layout.nodes.length, 6);
	assert.equal(topicPlan.layout.edges.length, 5);
	assertZeroOverlaps(topicPlan.layout.nodes);
	assert.ok(topicPlan.layout.nodes.some((n) => n.text.includes("User (Turn 1)")));
	// Every generated card carries a clean top-right ac_badge metadata pill.
	for (const node of topicPlan.layout.nodes) {
		const badge = (node.meta as any)?.ac_badge;
		assert.ok(badge && typeof badge.label === "string" && badge.label.length > 0, `missing ac_badge on ${node.id}`);
	}

	const socraticPlan = buildCanvasBoardPlan(tree, {
		mode: "socratic-board",
		turnsByIndex,
	});
	assert.ok(socraticPlan.socraticState);
	assert.equal(socraticPlan.socraticState.subskills.length, 2);
	assert.equal(socraticPlan.socraticState.currentSubskillId, "connection-migration");
	assertZeroOverlaps(socraticPlan.layout.nodes);
	const hubBadge = (socraticPlan.layout.nodes.find((n) => n.id === "socratic-hub")?.meta as any)?.ac_badge;
	assert.match(hubBadge?.label, /^Teaching ·/);
	const sub2Badge = (socraticPlan.layout.nodes.find((n) => n.id === "subskill-root-2")?.meta as any)?.ac_badge;
	assert.equal(sub2Badge?.label, "1/5 · Focus");

	const hubNode = socraticPlan.layout.nodes.find((n) => n.id === "socratic-hub");
	assert.ok(hubNode);
	assert.equal(isSocraticHubText(hubNode.text), true);
	const parsedHub = parseSkillMapCard(hubNode.text);
	assert.ok(parsedHub);
	assert.equal(parsedHub.topic, "QUIC vs TCP");
	assert.equal(parsedHub.subskills[0].level, 3);
	assert.equal(parsedHub.subskills[1].level, 1);
});

test("importer fallback: malformed LLM output produces a deterministic fallback tree", () => {
	const turns = parseTranscript("User: Hello\nAssistant: World\nUser: More\nAssistant: Details");
	const fallback = parseGeneratedTreeResponse("not json at all", undefined, turns, "My Chat");
	assert.equal(fallback.topic, "My Chat");
	assert.ok(fallback.branches.length >= 1);
	const plan = buildCanvasBoardPlan(fallback, { mode: "topic-tree" });
	assertZeroOverlaps(plan.layout.nodes);
});

test("importer sandbox e2e: multi-chunk dump -> mock OpenRouter HTTP -> merged resumable Canvas tree", async () => {
	let calls = 0;
	const chunkResponses: GeneratedConversationTree[] = [
		{
			topic: "Memory Models & Atomics",
			summary: "Part 1 covered store buffers and visibility.",
			branches: [
				{
					id: "store-buffers",
					title: "Store Buffers & Reordering",
					summary: "CPUs buffer writes locally before flushing to cache.",
					kind: "subskill",
					level: 2,
					sourceTurns: [1, 2],
					children: [
						{ id: "sb-1", title: "Dekker Litmus Test", summary: "Both reads can see 0 without a fence.", kind: "insight", sourceTurns: [2] },
					],
				},
			],
		},
		{
			topic: "Memory Models & Atomics",
			summary: "Part 2 covered Acquire-Release semantics.",
			branches: [
				{
					id: "store-buffers",
					title: "Store Buffers & Reordering",
					summary: "x86-TSO only allows StoreLoad reordering.",
					kind: "subskill",
					level: 3,
					sourceTurns: [3, 4],
					children: [
						{ id: "sb-2", title: "x86 vs ARM", summary: "ARM allows LoadLoad and StoreStore reordering too.", kind: "insight", sourceTurns: [4] },
					],
				},
				{
					id: "acq-rel",
					title: "Acquire-Release Pairing",
					summary: "Synchronizes-with relation between threads.",
					kind: "subskill",
					level: 1,
					misconceptions: ["Assumed relaxed atomics establish happens-before"],
					sourceTurns: [5, 6],
					children: [
						{ id: "ar-1", title: "Misconception", summary: "Relaxed guarantees atomicity only, not ordering.", kind: "misconception", sourceTurns: [6] },
					],
				},
			],
		},
	];

	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const payload = chunkResponses[Math.min(calls, chunkResponses.length - 1)];
			calls += 1;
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
			apiKey: "sk-or-v1-test-importer-key",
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

		const dump = Array.from({ length: 6 }, (_, i) => {
			const who = i % 2 === 0 ? "User" : "Assistant";
			return `${who}: Turn ${i + 1} ` + "memory model discussion ".repeat(45);
		}).join("\n\n");

		const turns = parseTranscript(dump);
		const chunks = chunkTranscript(turns, 3600);
		assert.equal(chunks.length, 2);

		// Privacy control: cancelling preview sends ZERO requests.
		const cancelGate = new PreviewGate(() => false);
		const cancelMsgs = buildImportChunkMessages(chunks[0], "socratic-board");
		const cancelled = await cancelGate.send(cancelMsgs, "test", async () => {
			await client.getResponse(cancelMsgs, { isJSON: true });
		});
		assert.equal(cancelled.sent, false);
		assert.equal(calls, 0);

		const trees: GeneratedConversationTree[] = [];
		for (const chunk of chunks) {
			const msgs = buildImportChunkMessages(chunk, "socratic-board");
			const resp = await client.getResponse(msgs, { isJSON: true });
			trees.push(parseGeneratedTreeResponse(resp.text, resp.json, chunk.turns));
		}

		assert.equal(calls, 2);
		const merged = mergeChunkTrees(trees);
		assert.equal(merged.branches.length, 2);
		assert.equal(merged.branches[0].children?.length, 2);

		const plan = buildCanvasBoardPlan(merged, { mode: "socratic-board" });
		assert.ok(plan.socraticState);
		assert.equal(plan.layout.nodes.length, 6);
		assert.equal(plan.layout.edges.length, 5);
		assertZeroOverlaps(plan.layout.nodes);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("importer wiring: importConversation uses preview-gated pluginApi and plugin exposes command", () => {
	const action = readPlugin("src/actions/importer/importConversation.ts");
	assert.match(action, /from "\.\.\/\.\.\/llm\/pluginApi\.ts"/);
	assert.doesNotMatch(action, /\bfetch\(|requestUrl\(/);

	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.match(plugin, /import-conversation-to-canvas/);
});
