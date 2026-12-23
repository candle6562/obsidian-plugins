// C2: privacy defaults, preview/cancel, context opt-ins, redaction, native
// estimator/search, and removal of the old scraping/captions/image surface.

import test from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_SETTINGS,
	resolveSettings,
} from "../src/settings/defaults.ts";
import {
	buildPreview,
	PreviewGate,
} from "../src/privacy/preview.ts";
import {
	assertContextAllowed,
	evaluateContextRequest,
} from "../src/privacy/guards.ts";
import {
	maskApiKey,
	redactLogError,
	redactLogPayload,
	redactSecrets,
} from "../src/privacy/redact.ts";
import {
	DEFAULT_CONTEXT_LIMIT,
	estimateMessagesTokens,
	estimateTokens,
	truncateToTokens,
} from "../src/llm/tokenizer.ts";
import { contextLimitForModel } from "../src/llm/models.ts";
import { searchPrompts } from "../src/search/nativeSearch.ts";
import { existsPlugin, readPlugin } from "./helpers.ts";

const KEY = "sk-or-v1-abcdefghijklmnop1234";

test("C2: privacy defaults are exactly the contract", () => {
	assert.equal(DEFAULT_SETTINGS.previewContext, true);
	assert.equal(DEFAULT_SETTINGS.requireZdr, true);
	assert.equal(DEFAULT_SETTINGS.allowFolderProcessing, false);
	assert.equal(DEFAULT_SETTINGS.allowVaultWideContext, false);
	assert.equal(DEFAULT_SETTINGS.debugLogging, false);
	assert.equal(DEFAULT_SETTINGS.apiKey, "");
	assert.equal(DEFAULT_SETTINGS.baseUrl, "https://openrouter.ai/api/v1");
});

test("C2: stored data cannot silently turn a privacy guard off", () => {
	const loaded = resolveSettings({
		previewContext: "false" as any,
		requireZdr: "no" as any,
		allowFolderProcessing: "yes" as any,
		allowVaultWideContext: 1 as any,
		debugLogging: "on" as any,
	} as any);
	assert.equal(loaded.previewContext, true);
	assert.equal(loaded.requireZdr, true);
	assert.equal(loaded.allowFolderProcessing, false);
	assert.equal(loaded.allowVaultWideContext, false);
	assert.equal(loaded.debugLogging, false);

	// Old upstream data had `debug`, not `debugLogging`; it must not enable logs.
	const migrated = resolveSettings({ debug: true } as any);
	assert.equal(migrated.debugLogging, false);
	assert.equal(migrated.previewContext, true);

	const explicit = resolveSettings({
		previewContext: false,
		allowFolderProcessing: true,
	} as any);
	assert.equal(explicit.previewContext, false);
	assert.equal(explicit.allowFolderProcessing, true);
});

test("C2: the preview shows the exact outgoing messages and token estimate", () => {
	const messages = [
		{ role: "system" as const, content: "be brief" },
		{ role: "user" as const, content: "note body text" },
	];
	const preview = buildPreview(messages, "openrouter/auto");
	assert.deepEqual(preview.messages, messages);
	assert.equal(preview.tokenCount, estimateMessagesTokens(messages));
	assert.ok(preview.tokenCount > 0);
	assert.equal(preview.chars, "be brief".length + "note body text".length);
	assert.equal(preview.contextLimit, DEFAULT_CONTEXT_LIMIT);
	assert.ok(preview.percentOfContext >= 0);
});

test("C2: cancel sends nothing; send runs exactly once", async () => {
	let calls = 0;
	const cancelled = new PreviewGate(() => false);
	const cancelResult = await cancelled.send([{ role: "user", content: "x" }], "m", async () => {
		calls++;
	});
	assert.equal(cancelResult.sent, false);
	assert.equal(calls, 0);
	assert.equal(cancelled.isPending, false);

	const confirmed = new PreviewGate((preview) => {
		assert.equal(preview.messages[0].content, "y");
		return true;
	});
	const sentResult = await confirmed.send([{ role: "user", content: "y" }], "m", async () => {
		calls++;
	});
	assert.equal(sentResult.sent, true);
	assert.equal(calls, 1);
});

test("C2: the plugin send path is the preview gate for every action", () => {
	const api = readPlugin("src/llm/pluginApi.ts");
	assert.match(api, /new PreviewGate\(/);
	assert.match(api, /settings\.previewContext/);
	assert.match(api, /buildPreview\(/);

	for (const file of [
		"src/actions/canvasNodeMenuActions/noteGenerator.ts",
		"src/actions/commands/runPromptFolder.ts",
		"src/actions/commands/relevantQuestions.ts",
		"src/actions/canvasNodeContextMenuActions/flashcards.ts",
		"src/actions/canvasNodeMenuActions/advancedCanvas.ts",
		"src/actions/socratic/canvasSocratic.ts",
		"src/actions/importer/importConversation.ts",
		"src/actions/critic/liveMarginCritic.ts",
		"src/modals/RefineCardModal.ts",
		"src/modals/SocraticLiteModal.ts",
	]) {
		const source = readPlugin(file);
		assert.match(source, /from ".*llm\/pluginApi\.ts"/, `${file} must use the preview-gated send path`);
		assert.doesNotMatch(source, /fetch\(|requestUrl\(/, `${file} must not call the network directly`);
	}
});

test("C2: folder and vault/recent context refuse without opt-in", () => {
	const closed = { allowFolderProcessing: false, allowVaultWideContext: false };
	const opened = { allowFolderProcessing: true, allowVaultWideContext: true };

	assert.equal(evaluateContextRequest("selected-note", closed).allowed, true);
	assert.equal(evaluateContextRequest("folder", closed).allowed, false);
	assert.match(evaluateContextRequest("folder", closed).reason, /Folder processing is off/);
	assert.equal(evaluateContextRequest("vault", closed).allowed, false);
	assert.equal(evaluateContextRequest("recent-files", closed).allowed, false);
	assert.match(evaluateContextRequest("vault", closed).reason, /Vault-wide context is off/);

	assert.equal(evaluateContextRequest("folder", opened).allowed, true);
	assert.equal(evaluateContextRequest("vault", opened).allowed, true);
	assert.equal(evaluateContextRequest("recent-files", opened).allowed, true);

	assert.throws(() => assertContextAllowed("folder", closed), /Folder processing is off/);
	assert.doesNotThrow(() => assertContextAllowed("selected-note", closed));
	assert.doesNotThrow(() => assertContextAllowed("folder", opened));
});

test("C2: keys and note bodies never reach a log or a display", () => {
	const masked = maskApiKey(KEY);
	assert.equal(masked.includes("abcdefghijklmnop"), false);
	assert.match(masked, /^sk-o.*1234$/);
	assert.equal(maskApiKey(""), "(not set)");
	assert.equal(maskApiKey("short"), "••••••••");

	const text = `key=${KEY} and note body`;
	assert.doesNotMatch(redactSecrets(text, [KEY]), /abcdefghijklmnop/);
	assert.doesNotMatch(redactSecrets(`token sk-abcdefghijklmnop`), /abcdefghijklmnop/);

	const longNote = "secret note text ".repeat(40);
	const payload = redactLogPayload(
		[{ role: "user", content: longNote }],
		"openrouter/auto",
		[KEY]
	);
	assert.equal(payload.messages[0].chars, longNote.length);
	assert.ok(payload.messages[0].preview.length <= 61);
	assert.equal(payload.messages[0].preview.includes(longNote), false);

	const error = redactLogError(new Error(`401 for ${KEY}`), [KEY]);
	assert.doesNotMatch(error, /abcdefghijklmnop/);
});

test("C2: the settings UI exposes URL, masked key, spending advice, free-text model and presets", () => {
	const settingsTab = readPlugin("src/settings/SettingsTab.ts");
	assert.match(settingsTab, /API base URL/);
	assert.match(settingsTab, /maskApiKey\(/);
	assert.match(settingsTab, /inputEl\.type = "password"/);
	assert.match(settingsTab, /spending cap/i);
	assert.match(settingsTab, /Free-text model id/);
	assert.match(settingsTab, /MODEL_PRESETS/);
	assert.match(settingsTab, /Preview before sending/);
	assert.match(settingsTab, /Allow folder processing/);
	assert.match(settingsTab, /Allow vault-wide context/);
	assert.match(settingsTab, /Debug logging/);
	// No leftover image/youtube settings.
	assert.doesNotMatch(settingsTab, /Image Model|Youtube API key/);
});

test("C2: native estimator and search replace js-tiktoken and fuse.js", () => {
	assert.ok(estimateTokens("hello world") > 0);
	assert.ok(estimateTokens("a".repeat(4000)) > estimateTokens("a".repeat(400)));
	assert.equal(estimateTokens(""), 0);
	assert.equal(truncateToTokens("abcdefghij", 2).length, 8);
	assert.equal(truncateToTokens("abc", 100), "abc");
	assert.equal(contextLimitForModel("openrouter/auto"), DEFAULT_CONTEXT_LIMIT);
	assert.equal(contextLimitForModel("made-up/model"), DEFAULT_CONTEXT_LIMIT);
	assert.equal(contextLimitForModel("anthropic/claude-3.5-sonnet"), 200000);

	const prompts = [
		{ act: "Poet", prompt: "Write a poem about the sea" },
		{ act: "Scientist", prompt: "Explain physics with equations" },
		{ act: "Poem critic", prompt: "Critique a poem" },
	];
	assert.deepEqual(searchPrompts(prompts, "poem").map((p) => p.act), ["Poem critic", "Poet"]);
	assert.deepEqual(searchPrompts(prompts, "physics").map((p) => p.act), ["Scientist"]);
	assert.deepEqual(searchPrompts(prompts, "poem physics"), []);
	assert.deepEqual(searchPrompts(prompts, "").map((p) => p.act), ["Poem critic", "Poet", "Scientist"]);

	assert.equal(existsPlugin("src/search/nativeSearch.ts"), true);
	const allSource = [
		readPlugin("src/settings/defaults.ts"),
		readPlugin("src/settings/AugmentedCanvasSettings.ts"),
		readPlugin("src/modals/SystemPromptsModal.ts"),
		readPlugin("src/llm/openrouterClient.ts"),
	].join("\n");
	// Check imports, not prose: comments may name the old libraries.
	const imports = allSource
		.split("\n")
		.filter((line) => /^\s*(import|export .*from|require\()/.test(line))
		.join("\n");
	assert.doesNotMatch(imports, /fuse\.js|js-tiktoken|"openai"/);
});

test("C2: obsolete scraping, captions and image code is gone", () => {
	for (const removed of [
		"src/utils/websiteContentUtils.ts",
		"src/utils/chatgpt.ts",
		"src/actions/commands/websiteContent.ts",
		"src/actions/commands/youtubeCaptions.ts",
		"src/actions/canvasNodeContextMenuActions/generateImage.ts",
		"src/obsidian/imageUtils.ts",
	]) {
		assert.equal(existsPlugin(removed), false, `${removed} should be deleted`);
	}

	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.doesNotMatch(plugin, /Generate image|youtube|Youtube|website/i);
	assert.doesNotMatch(plugin, /InputModal/);
	assert.equal(existsPlugin("src/modals/InputModal.ts"), false);

	const utils = readPlugin("src/utils.ts");
	assert.doesNotMatch(utils, /getYouTubeVideoId|getImageSaveFolderPath|generateImage/);
});
