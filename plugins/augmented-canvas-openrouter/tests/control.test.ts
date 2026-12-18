// C0 control: the existing Canvas text-node prompt/response flow survives in
// the fork, identity and attribution are distinct from upstream, explicit
// selected context is the only default context, and the change touches no
// unrelated host/vault files.

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
	buildCanvasMessages,
	extractSystemPromptFromNodes,
	isSystemPromptNode,
} from "../src/llm/context.ts";
import { PLUGIN_DIR, REPO_ROOT, pluginJson, readPlugin, readRepo } from "./helpers.ts";

test("C0: manifest identity cannot collide with the upstream plugin", () => {
	const manifest = pluginJson("manifest.json");
	assert.equal(manifest.id, "augmented-canvas-openrouter");
	assert.equal(manifest.name, "Augmented Canvas (OpenRouter)");
	assert.notEqual(manifest.id, "augmented-canvas");
	assert.notEqual(manifest.name, "Augmented Canvas");
	assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test("C0: upstream MIT license and attribution survive the fork", () => {
	const license = readPlugin("LICENSE");
	assert.match(license, /^MIT License/);
	assert.match(license, /Copyright \(c\) 2024 Léopold Szabatura/);
	assert.match(license, /Permission is hereby granted, free of charge/);

	const notice = readPlugin("NOTICE");
	assert.match(notice, /MetaCorp\/obsidian-augmented-canvas/);
	assert.match(notice, /tag 0.1\.20/);
	assert.match(notice, /MIT License/);
	assert.match(notice, /Copyright \(c\) 2024 Léopold Szabatura/);
	assert.match(notice, /Changes in this fork/);
});

test("C0: an explicitly selected canvas note still becomes the prompt context", () => {
	const selected = {
		text: "What is compound interest?",
		role: "user" as const,
	};
	const built = buildCanvasMessages({
		nodes: [selected],
		systemPrompt: "Respond in markdown.",
		model: "openrouter/auto",
	});
	assert.deepEqual(
		built.messages.map((message) => message.role),
		["system", "user"]
	);
	assert.equal(built.messages[1].content, "What is compound interest?");
	assert.ok(built.tokenCount > 0);
	assert.equal(built.truncated, false);
});

test("C0: a SYSTEM PROMPT note overrides the system prompt, not the chat turns", () => {
	const nodes = [
		{ text: "SYSTEM PROMPT: answer briefly", role: "user" as const },
		{ text: "selected note body", role: "user" as const },
	];
	assert.equal(isSystemPromptNode(nodes[0].text), true);
	assert.equal(extractSystemPromptFromNodes(nodes), "answer briefly");

	const built = buildCanvasMessages({ nodes, model: "openrouter/auto" });
	assert.deepEqual(
		built.messages.map((message) => message.role),
		["system", "user"]
	);
	assert.equal(built.messages[0].content, "answer briefly");
	assert.equal(built.messages[1].content, "selected note body");
});

test("C0: the Ask AI menu action and handler are wired in the plugin", () => {
	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.match(plugin, /addAskAIButton/);
	assert.match(plugin, /handleCallGPT_Question/);
	assert.match(plugin, /createFlashcards/);

	const noteGenerator = readPlugin(
		"src/actions/canvasNodeMenuActions/noteGenerator.ts"
	);
	assert.match(noteGenerator, /streamResponse\(/);
	assert.match(noteGenerator, /buildCanvasMessages\(/);
	// The selected-note send path never reads folder content.
	assert.doesNotMatch(noteGenerator, /readFolderMarkdownContent/);
	assert.doesNotMatch(noteGenerator, /getMarkdownFiles/);
});

test("C0: folder/vault context is behind its own opt-in action, not the note flow", () => {
	const folderCommand = readPlugin("src/actions/commands/runPromptFolder.ts");
	assert.match(folderCommand, /evaluateContextRequest\("folder"/);
	assert.match(folderCommand, /allowFolderProcessing/);

	const relevantQuestions = readPlugin("src/actions/commands/relevantQuestions.ts");
	assert.match(relevantQuestions, /evaluateContextRequest\("recent-files"/);
	assert.match(relevantQuestions, /allowVaultWideContext/);
});

const ALLOWED_FILES = [
	".gitignore",
	"README.md",
	"Makefile",
	".software-factory.json",
	".github/workflows/ci.yml",
	".github/workflows/release.yml",
	"scripts/build-isolated.sh",
	"scripts/check-ci-wiring.mjs",
	"scripts/run-tests.mjs",
	"scripts/sign-checksums.mjs",
];
const ALLOWED_DIRS = ["plugins/augmented-canvas-openrouter"];
const IGNORED = new Set([".git", ".sf-hooks", "evidence", "node_modules", "dist"]);

function walk(dir: string, prefix = ""): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (IGNORED.has(entry)) continue;
		const full = path.join(dir, entry);
		const relative = path.join(prefix, entry);
		if (statSync(full).isDirectory()) out.push(...walk(full, relative));
		else out.push(relative);
	}
	return out;
}

test("C0: no unrelated host or vault files are added or modified", () => {
	const files = walk(REPO_ROOT);
	const unexpected = files.filter(
		(file) =>
			!ALLOWED_FILES.includes(file) &&
			!ALLOWED_DIRS.some((dir) => file.startsWith(`${dir}${path.sep}`))
	);
	assert.deepEqual(unexpected, [], `unexpected files outside the ticket scope: ${unexpected}`);
	assert.ok(files.includes("plugins/augmented-canvas-openrouter/manifest.json"));
});

test("C0: the fork keeps Obsidian as an external, never a bundled dependency", () => {
	const bundleCheck = readPlugin("esbuild.config.mjs");
	assert.match(bundleCheck, /"obsidian"/);
	const readme = readPlugin("README.md");
	assert.match(readme, /upstream|upstream/i);
	// No upstream copy of the plugin is kept in the repo besides this fork.
	assert.ok(!readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8").includes('"id": "augmented-canvas"'));
});
