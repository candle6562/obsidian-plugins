// Tests for always-visible card action buttons, configurable feature settings,
// Red Misconceptions, Tangent Forks, Converging Boss Node, Distill-to-Note,
// and the opt-in Live Margin Critic (including full HTTP sandbox simulation).

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { DEFAULT_SETTINGS, resolveSettings } from "../src/settings/defaults.ts";
import { actionsForCard } from "../src/canvas/cardActions.ts";
import { findSideCardPosition, rectsOverlap } from "../src/canvas/treeLayout.ts";
import { badgeForMarginCritic } from "../src/canvas/cardBadges.ts";
import {
	buildCriticExplainMessages,
	buildMarginCriticMessages,
	hashCardContent,
	parseMarginCriticResponse,
	shouldEvaluateCardForCritic,
} from "../src/critic/marginCritic.ts";
import {
	buildDistillBranchMessages,
	buildMisconceptionDrillMessages,
	buildTangentAnswerMessages,
	sanitizeVaultFileName,
} from "../src/socratic/protocol.ts";
import { createInitialSessionState } from "../src/socratic/state.ts";
import { createOpenRouterClient } from "../src/llm/openrouterClient.ts";
import { PreviewGate } from "../src/privacy/preview.ts";
import {
	buildAskRefineFollowUpMessages,
	buildAskRefineInitialMessages,
	buildFollowUpRefineMessages,
	buildInitialRefineMessages,
	cleanRefinedOutput,
} from "../src/refine/refineProtocol.ts";
import {
	badgeForLiteVerdict,
	buildSocraticLiteStartMessages,
	buildSocraticLiteTurnMessages,
	createSocraticLiteState,
	formatLiteFullSessionCard,
	formatLiteSummaryCard,
	parseSocraticLiteResponse,
} from "../src/socratic/liteProtocol.ts";
import { readPlugin } from "./helpers.ts";

test("settings: Socratic & Margin Critic defaults are safe and resist malformed data", () => {
	assert.equal(DEFAULT_SETTINGS.showCardBadges, true);
	assert.equal(DEFAULT_SETTINGS.showCardActionButtons, true);
	assert.equal(DEFAULT_SETTINGS.showCanvasHelpButton, true);
	assert.equal(DEFAULT_SETTINGS.socraticMasteryHeatmap, true);
	assert.equal(DEFAULT_SETTINGS.socraticMisconceptionNodes, true);
	assert.equal(DEFAULT_SETTINGS.socraticTangentFork, true);
	assert.equal(DEFAULT_SETTINGS.socraticBossNode, true);
	assert.equal(DEFAULT_SETTINGS.socraticDistillToNote, true);
	assert.equal(DEFAULT_SETTINGS.socraticDefaultTargetLevel, 4);
	assert.equal(DEFAULT_SETTINGS.distillFolder, "Socratic Notes");

	// Margin Critic is strictly opt-in and preview-gated by default.
	assert.equal(DEFAULT_SETTINGS.marginCriticEnabled, false);
	assert.equal(DEFAULT_SETTINGS.marginCriticSkipPreview, false);
	assert.equal(DEFAULT_SETTINGS.marginCriticMode, "disagree-or-deepen");
	assert.equal(DEFAULT_SETTINGS.marginCriticDebounceMs, 2500);
	assert.equal(DEFAULT_SETTINGS.marginCriticMinChars, 25);

	// Malformed stored data cannot silently enable auto-triggers or skip preview.
	const bad = resolveSettings({
		marginCriticEnabled: "true" as any,
		marginCriticSkipPreview: 1 as any,
		marginCriticMode: "invalid-mode" as any,
		marginCriticDebounceMs: 10,
		marginCriticMinChars: 99999,
		socraticDefaultTargetLevel: 99 as any,
	} as any);
	assert.equal(bad.marginCriticEnabled, false);
	assert.equal(bad.marginCriticSkipPreview, false);
	assert.equal(bad.marginCriticMode, "disagree-or-deepen");
	assert.equal(bad.marginCriticDebounceMs, 500);
	assert.equal(bad.marginCriticMinChars, 2000);
	assert.equal(bad.socraticDefaultTargetLevel, 4);
});

test("card actions: always-visible bottom buttons reflect card role and user settings", () => {
	const allOn = DEFAULT_SETTINGS;

	const hubReady = actionsForCard(
		{
			socratic_role: "hub",
			socratic_ready_for_boss: true,
			socratic_has_misconceptions: true,
		},
		allOn
	);
	assert.deepEqual(
		hubReady.map((a) => a.id),
		["unlock-boss", "drill-misconceptions", "spaced-review", "copy-state"]
	);

	const subBtns = actionsForCard({ socratic_role: "subskill" }, allOn);
	assert.deepEqual(
		subBtns.map((a) => a.id),
		["evaluate", "distill-branch"]
	);

	const tutorBtns = actionsForCard({ socratic_role: "tutor-turn" }, allOn);
	assert.deepEqual(
		tutorBtns.map((a) => a.id),
		["reply", "just-tell-me", "explore-tangent"]
	);

	const answerBtns = actionsForCard({ socratic_role: "user-answer" }, allOn);
	assert.deepEqual(
		answerBtns.map((a) => a.id),
		["evaluate", "harder", "easier"]
	);

	const criticBtns = actionsForCard({ ac_critic_role: "commentary" }, allOn);
	assert.deepEqual(
		criticBtns.map((a) => a.id),
		["critic-probe", "critic-explain", "critic-dismiss"]
	);

	const miscOpen = actionsForCard({ socratic_role: "misconception" }, allOn);
	assert.deepEqual(
		miscOpen.map((a) => a.id),
		["retest-misconception", "resolve-misconception"]
	);
	assert.deepEqual(
		actionsForCard(
			{ socratic_role: "misconception", socratic_misconception_resolved: true },
			allOn
		),
		[]
	);

	// Disabling individual toggles hides just those buttons.
	assert.deepEqual(
		actionsForCard(
			{ socratic_role: "tutor-turn" },
			{ ...allOn, socraticTangentFork: false }
		).map((a) => a.id),
		["reply", "just-tell-me"]
	);
	assert.deepEqual(
		actionsForCard(
			{ socratic_role: "subskill" },
			{ ...allOn, socraticDistillToNote: false }
		).map((a) => a.id),
		["evaluate"]
	);

	// Turning off bottom buttons globally removes all of them.
	assert.deepEqual(
		actionsForCard(
			{ socratic_role: "tutor-turn" },
			{ ...allOn, showCardActionButtons: false }
		),
		[]
	);
});

test("layout: side card placement avoids overlaps on both right and left sides", () => {
	const anchor = { x: 400, y: 200, width: 360, height: 180 };
	const blockerRight = { x: 856, y: 200, width: 380, height: 190 };
	const existing = [anchor, blockerRight];

	const rightPos = findSideCardPosition(existing, anchor, { width: 380, height: 180 }, "right");
	const rightRect = { ...rightPos, width: 380, height: 180 };
	for (const r of existing) assert.equal(rectsOverlap(rightRect, r, 0), false);
	assert.ok(rightPos.y > blockerRight.y + blockerRight.height);

	const leftPos = findSideCardPosition(existing, anchor, { width: 360, height: 160 }, "left");
	const leftRect = { ...leftPos, width: 360, height: 160 };
	for (const r of existing) assert.equal(rectsOverlap(leftRect, r, 0), false);
	assert.ok(leftPos.x + 360 < anchor.x);
});

test("socratic extras: misconception drill, tangent, and distill prompts build cleanly", () => {
	const state = createInitialSessionState("Raft Consensus", 4);
	state.misconceptions = ["Thought old-term entries commit by majority alone"];
	const drillMsgs = buildMisconceptionDrillMessages(state);
	assert.equal(drillMsgs.length, 2);
	assert.match(drillMsgs[1].content, /old-term entries commit/);

	const tangentMsgs = buildTangentAnswerMessages("AppendEntries rule", "Does Raft decrement nextIndex by 1?");
	assert.match(tangentMsgs[0].content, /Do NOT switch into Socratic quiz mode/);
	assert.match(tangentMsgs[1].content, /decrement nextIndex/);

	const distillMsgs = buildDistillBranchMessages({
		topic: "Raft",
		subskillName: "Commit Safety",
		branchTexts: ["Q1: Figure 8", "A1: Current term rule"],
		misconceptions: ["Old-term majority commit"],
	});
	assert.match(distillMsgs[0].content, /Core Mental Model/);
	assert.match(distillMsgs[1].content, /Figure 8/);

	assert.equal(sanitizeVaultFileName("Raft: Commit / Safety?*"), "Raft Commit Safety");
	assert.equal(sanitizeVaultFileName("   "), "Socratic Note");
});

test("margin critic: eligibility filters out short, assistant, unchanged, and dismissed cards", () => {
	const note = "A newly elected Raft leader commits old-term entries immediately once replicated.";
	const hash = hashCardContent(note);

	assert.equal(
		shouldEvaluateCardForCritic({ text: "Too short", minChars: 25 }).eligible,
		false
	);
	assert.equal(
		shouldEvaluateCardForCritic({
			text: note,
			meta: { chat_role: "assistant" },
			minChars: 25,
		}).eligible,
		false
	);
	assert.equal(
		shouldEvaluateCardForCritic({
			text: note,
			meta: { socratic_role: "user-answer" },
			minChars: 25,
		}).eligible,
		false
	);
	assert.equal(
		shouldEvaluateCardForCritic({
			text: note,
			minChars: 25,
			lastEvaluatedHash: hash,
		}).eligible,
		false
	);
	assert.equal(
		shouldEvaluateCardForCritic({
			text: note,
			minChars: 25,
			dismissedHash: hash,
		}).eligible,
		false
	);

	// Fresh user card is eligible; manual override also works.
	assert.equal(
		shouldEvaluateCardForCritic({ text: note, minChars: 25 }).eligible,
		true
	);
	assert.equal(
		shouldEvaluateCardForCritic({
			text: note,
			minChars: 25,
			lastEvaluatedHash: hash,
			forceManual: true,
		}).eligible,
		true
	);

	// Parser fails silent on malformed output.
	assert.deepEqual(parseMarginCriticResponse("broken non-json"), {
		intervene: false,
	});
	assert.deepEqual(parseMarginCriticResponse("", { intervene: false }), {
		intervene: false,
	});

	const explain = buildCriticExplainMessages(note, "Figure 8 prevents this.");
	assert.match(explain[1].content, /Figure 8/);
});

test("margin critic sandbox e2e: silent on solid note, disagrees on flaw, deepens on gap", async () => {
	let calls = 0;
	const replies = [
		{ intervene: false },
		{
			intervene: true,
			kind: "disagreement",
			edgeLabel: "Disagrees · Fig 8",
			headline: "Wait — Are You Sure?",
			commentary:
				"A leader may only commit entries from its current term by counting replicas.",
		},
		{
			intervene: true,
			kind: "deepen",
			edgeLabel: "More to learn",
			headline: "Stale Leader Reads",
			commentary:
				"What if the leader is partitioned away? Look at ReadIndex or Leader Leases.",
		},
	];

	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const payload = replies[Math.min(calls, replies.length - 1)];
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
			apiKey: "sk-or-v1-test-critic-key",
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
		const msgs1 = buildMarginCriticMessages(
			"Quorum is floor(N/2)+1 so any two majorities intersect.",
			"disagree-or-deepen"
		);
		const cancelGate = new PreviewGate(() => false);
		const cancelled = await cancelGate.send(msgs1, "test", async () => {
			await client.getResponse(msgs1, { isJSON: true });
		});
		assert.equal(cancelled.sent, false);
		assert.equal(calls, 0);

		// Note 1: accurate -> silent
		const r1 = await client.getResponse(msgs1, { isJSON: true });
		const d1 = parseMarginCriticResponse(r1.text, r1.json);
		assert.equal(d1.intervene, false);
		assert.equal(badgeForMarginCritic("silent").label, "✓ Checked · Silent");

		// Note 2: factual flaw -> disagreement
		const msgs2 = buildMarginCriticMessages(
			"A Raft leader commits old-term entries as soon as a majority has them.",
			"disagree-or-deepen"
		);
		const r2 = await client.getResponse(msgs2, { isJSON: true });
		const d2 = parseMarginCriticResponse(r2.text, r2.json);
		assert.equal(d2.intervene, true);
		assert.equal(d2.kind, "disagreement");
		assert.equal(d2.edgeLabel, "Disagrees · Fig 8");

		// Note 3: edge case -> deepen
		const msgs3 = buildMarginCriticMessages(
			"Reads served from the leader are always linearizable.",
			"disagree-or-deepen"
		);
		const r3 = await client.getResponse(msgs3, { isJSON: true });
		const d3 = parseMarginCriticResponse(r3.text, r3.json);
		assert.equal(d3.intervene, true);
		assert.equal(d3.kind, "deepen");
		assert.equal(calls, 3);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("wiring: Margin Critic uses preview-gated pluginApi and SettingsTab exposes all controls", () => {
	const criticAction = readPlugin("src/actions/critic/liveMarginCritic.ts");
	assert.match(criticAction, /from "\.\.\/\.\.\/llm\/pluginApi\.ts"/);
	assert.doesNotMatch(criticAction, /\bfetch\(|requestUrl\(/);

	const settingsTab = readPlugin("src/settings/SettingsTab.ts");
	for (const label of [
		"Top-right card status badges",
		"Always-visible card action buttons",
		'Show "? Guide" button on Canvas',
		"Open Quick Guide",
		"Mastery Heatmap colors",
		"Red Misconception side-nodes",
		"Tangent Fork",
		"Converging Boss Node Final Assessment",
		"Distill Branch",
		"Enable Live Margin Critic by default",
		"Margin Critic intervention mode",
		"Trigger debounce (ms)",
		"Margin Critic model override",
		"Bypass preview modal for Margin Critic triggers",
	]) {
		assert.ok(settingsTab.includes(label), `SettingsTab missing control: ${label}`);
	}

	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	for (const cmd of [
		"socratic-tutor-explore-tangent",
		"socratic-tutor-drill-misconceptions",
		"socratic-tutor-boss-node",
		"socratic-tutor-distill-branch",
		"margin-critic-toggle",
		"margin-critic-check-card",
		"refine-card-with-ai",
		"socratic-lite-check",
		"open-quick-guide",
	]) {
		assert.ok(plugin.includes(cmd), `Plugin missing command: ${cmd}`);
	}
});

test("ask-ai & lite settings: defaults and clamping work safely", () => {
	assert.match(DEFAULT_SETTINGS.askAiDefaultPrompt, /Critique.*succinct/i);
	assert.equal(DEFAULT_SETTINGS.askRefineAutoRun, false);
	assert.equal(DEFAULT_SETTINGS.socraticLiteQuestionCount, 4);
	assert.equal(DEFAULT_SETTINGS.skipPreviewForInteractiveModals, true);

	const clampedLow = resolveSettings({ socraticLiteQuestionCount: 1 } as any);
	assert.equal(clampedLow.socraticLiteQuestionCount, 3);
	const clampedHigh = resolveSettings({ socraticLiteQuestionCount: 99 } as any);
	assert.equal(clampedHigh.socraticLiteQuestionCount, 5);
	const emptyPrompt = resolveSettings({ askAiDefaultPrompt: "   " } as any);
	assert.equal(emptyPrompt.askAiDefaultPrompt, DEFAULT_SETTINGS.askAiDefaultPrompt);
	assert.equal(resolveSettings({ askRefineAutoRun: "true" as any }).askRefineAutoRun, false);
});

test("unified ask/refine protocol: supports both ask/critique and refine with follow-up edits", () => {
	const askInit = buildAskRefineInitialMessages({
		originalText: "Git worktree lets you check out multiple branches.",
		mode: "ask",
		instruction: DEFAULT_SETTINGS.askAiDefaultPrompt,
		parentContext: "Git basics",
	});
	assert.equal(askInit.length, 2);
	assert.match(askInit[0].content, /succinct/i);
	assert.match(askInit[1].content, /Critique this note/);

	const init = buildInitialRefineMessages("Git worktree lets you check out multiple branches.", "Git basics");
	assert.equal(init.length, 2);
	assert.match(init[0].content, /NO preamble/);
	assert.match(init[1].content, /Git worktree/);
	assert.match(init[1].content, /Git basics/);

	const follow = buildFollowUpRefineMessages({
		originalText: "Git worktree lets you check out multiple branches.",
		currentDraft: "## Git Worktree\nEach worktree has its own working tree and HEAD.",
		followUpInstruction: "Add one sentence on the branch exclusivity rule.",
		previousInstructions: ["Make concise"],
	});
	assert.match(follow[1].content, /keep any manual edits/);
	assert.match(follow[1].content, /own working tree and HEAD/);
	assert.match(follow[1].content, /branch exclusivity/);

	const askFollow = buildAskRefineFollowUpMessages({
		originalText: "Worktrees share .git.",
		currentDraft: "Concise critique here.",
		mode: "ask",
		followUpInstruction: "Give a concrete failure mode.",
	});
	assert.match(askFollow[1].content, /concrete failure mode/);

	assert.equal(
		cleanRefinedOutput("```markdown\n## Title\nBody\n```"),
		"## Title\nBody"
	);
	assert.equal(cleanRefinedOutput("Plain body"), "Plain body");
});

test("socratic lite sandbox e2e: 3-question popup loop -> verdict -> summary, full Q&A, and updated note", async () => {
	let calls = 0;
	const replies = [
		{
			done: false,
			question: "In your own words, what is shared between two git worktrees and what is separate?",
			tag: "Core mechanism",
		},
		{
			done: false,
			feedback: "Spot on — object store and refs are shared while working tree and index are separate.",
			question: "What happens if you try to check out `main` in a second worktree while `main` is already checked out in the first?",
			tag: "Edge case",
		},
		{
			done: true,
			verdict: {
				status: "solid",
				headline: "Strong grasp of worktrees",
				nailed: [
					"Distinguished shared .git objects from per-worktree index/HEAD",
					"Explained branch checkout exclusivity",
				],
				gaps: ["Mentioned `git worktree prune` for deleted folders"],
				takeaway: "Worktrees share one repo database while isolating working trees and branches.",
				suggestedUpdatedNote:
					"## Git Worktrees\n\n- **Shared:** object store, refs, remotes.\n- **Isolated per worktree:** working directory, staging index, HEAD.\n- **Rule:** a branch cannot be checked out in two worktrees at once (use detached HEAD or a new branch).",
			},
		},
	];

	const server = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			const payload = replies[Math.min(calls, replies.length - 1)];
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
			apiKey: "sk-or-v1-test-lite-key",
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

		const state = createSocraticLiteState(
			"## Git Worktrees\nWorktrees let you work on multiple branches simultaneously without cloning.",
			3
		);
		assert.equal(state.topic, "Git Worktrees");
		assert.equal(state.maxQuestions, 3);

		// Q1
		const m1 = buildSocraticLiteStartMessages(state);
		const r1 = await client.getResponse(m1, { isJSON: true });
		const p1 = parseSocraticLiteResponse(r1.text, r1.json, state.originalCardText);
		assert.equal(p1.done, false);
		state.questionsAsked = 1;
		state.turns.push({ role: "tutor", text: p1.question!, tag: p1.tag });

		// Q2
		state.turns.push({ role: "user", text: "Object DB is shared, working tree & index are separate." });
		const m2 = buildSocraticLiteTurnMessages(state, { userAnswer: "Object DB is shared, working tree & index are separate." });
		const r2 = await client.getResponse(m2, { isJSON: true });
		const p2 = parseSocraticLiteResponse(r2.text, r2.json, state.originalCardText);
		assert.equal(p2.done, false);
		state.questionsAsked = 2;
		state.turns.push({ role: "tutor", text: p2.question!, tag: p2.tag });

		// Wrap up / Final verdict
		state.turns.push({ role: "user", text: "Git refuses to prevent conflicting updates to the same branch ref." });
		const m3 = buildSocraticLiteTurnMessages(state, {
			userAnswer: "Git refuses to prevent conflicting updates to the same branch ref.",
			action: "wrap-up",
		});
		const r3 = await client.getResponse(m3, { isJSON: true });
		const p3 = parseSocraticLiteResponse(r3.text, r3.json, state.originalCardText);
		assert.equal(p3.done, true);
		assert.ok(p3.verdict);
		state.completed = true;
		state.verdict = p3.verdict;

		assert.equal(badgeForLiteVerdict(state.verdict.status).label, "✓ Solid");
		const summaryCard = formatLiteSummaryCard(state);
		assert.match(summaryCard, /Socratic Lite: Git Worktrees/);
		assert.match(summaryCard, /Strong grasp of worktrees/);
		const fullCard = formatLiteFullSessionCard(state);
		assert.match(fullCard, /Session Q&A/);
		assert.match(fullCard, /Object DB is shared/);
		assert.match(state.verdict.suggestedUpdatedNote, /branch cannot be checked out in two worktrees/);
		assert.equal(calls, 3);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("modals wiring: single AI dropdown houses Ask/Refine AI, Socratic Lite, Socratic Tutor, Critic & Guide", () => {
	const adv = readPlugin("src/actions/canvasNodeMenuActions/advancedCanvas.ts");
	assert.match(adv, /new Menu\(\)/);
	assert.match(adv, /AskRefineModal/);
	assert.match(adv, /SocraticLiteModal/);
	assert.match(adv, /SocraticSessionModal/);
	assert.match(adv, /Margin Critic: Check this card/);
	assert.match(adv, /Quick Guide/);

	const askRefineModal = readPlugin("src/modals/AskRefineModal.ts");
	assert.match(askRefineModal, /from "\.\.\/llm\/pluginApi\.ts"/);
	assert.doesNotMatch(askRefineModal, /\bfetch\(|requestUrl\(/);

	const liteModal = readPlugin("src/modals/SocraticLiteModal.ts");
	assert.match(liteModal, /from "\.\.\/llm\/pluginApi\.ts"/);
	assert.doesNotMatch(liteModal, /\bfetch\(|requestUrl\(/);

	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.match(plugin, /ask-refine-card/);
});
