// C1-C6: macOS-only ChatGPT via Codex. Fake CLI executable, synthetic text,
// no credentials, no network and no paid calls. The fake CLI is spawned as a
// real subprocess so argv, stdin, cwd, env and cancellation are exercised for
// real; the isolation gate is proved fail-closed.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	CODEX_MODEL_IDS,
	DEFAULT_ISOLATION_POLICY,
	ISOLATION_VERIFIED_CLI_VERSIONS,
	buildCodexArgv,
	buildCodexEnv,
	buildCodexPrompt,
	isEffortSupported,
	isIsolationVerified,
	isSupportedCodexModel,
	parseCodexVersion,
	resolveCodexExecutable,
	supportedEffortsFor,
	type IsolationPolicy,
} from "../src/codex/policy.ts";
import {
	DEFAULT_DEVICE_STATE,
	DEVICE_STATE_KEY,
	createDeviceStateStore,
	createMemoryStorage,
	effortForModel,
	resolveDeviceState,
	setEffortForModel,
	setProvider,
} from "../src/codex/deviceState.ts";
import {
	classifyLogin,
	evaluateCodexSetup,
	probeCodexSetup,
} from "../src/codex/setup.ts";
import { runCodexOnce, type CodexChild, type SpawnCodex } from "../src/codex/runner.ts";
import {
	askCodexWithPreview,
	buildCodexPreview,
	evaluateStoredSetup,
} from "../src/codex/ask.ts";
import { buildChatRequestBody } from "../src/llm/openrouterClient.ts";
import { DEFAULT_SETTINGS, resolveSettings } from "../src/settings/defaults.ts";
import { TESTS_DIR } from "./helpers.ts";

const FAKE_SOURCE = readFileSync(path.join(TESTS_DIR, "fixtures", "fake-codex.mjs"), "utf8");
const VERIFIED: IsolationPolicy = { verifiedCliVersions: ["0.177.4"] };
const CANARY_PATH = "/etc/passwd"; // never read by tests; only referenced by the fake tool event

function probePath(candidate: string) {
	try {
		const stat = statSync(candidate);
		let executable = false;
		try {
			// Any execute bit is enough for the resolver contract.
			executable = (stat.mode & 0o111) !== 0;
		} catch {
			executable = false;
		}
		return { realPath: realpathSync(candidate), isFile: stat.isFile(), isExecutable: executable };
	} catch {
		return null;
	}
}

function makeFakeCodex(scenario: Record<string, unknown> = {}) {
	const dir = mkdtempSync(path.join(tmpdir(), "ac-codex-bin-"));
	const binary = path.join(dir, "codex");
	writeFileSync(binary, `#!${process.execPath}\n${FAKE_SOURCE}`);
	chmodSync(binary, 0o755);
	writeFileSync(path.join(dir, "scenario.json"), JSON.stringify(scenario));
	return {
		dir,
		binary,
		records(): any[] {
			return readdirSync(dir)
				.filter((name) => name.startsWith("record-"))
				.map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8")));
		},
		cleanup() {
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function realSpawn(): SpawnCodex {
	return ((binary, argv, options) =>
		nodeSpawn(binary, argv, options) as unknown as CodexChild) as SpawnCodex;
}

/** A spawn spy that fails the test if the adapter launches anything. */
function recordingSpawn() {
	const calls: Array<{ binary: string; argv: string[] }> = [];
	const spawn: SpawnCodex = ((binary: string, argv: string[]) => {
		calls.push({ binary, argv });
		throw new Error("unexpected spawn");
	}) as unknown as SpawnCodex;
	return { spawn, calls };
}

function baseDeps(overrides: Record<string, any> = {}) {
	const inserted: string[] = [];
	const notices: string[] = [];
	const temps: string[] = [];
	const state = resolveDeviceState({
		enabled: true,
		provider: "codex",
		codexModel: "gpt-6.3-astra",
		effortByModel: { "gpt-6.3-astra": "auto" },
		lastSetup: { ok: true, version: "0.177.4", login: "chatgpt", model: "gpt-6.3-astra", effort: "auto" },
	});
	const fake = makeFakeCodex({ mode: "final", answer: "Synthetic final answer." });
	return {
		fake,
		inserted,
		notices,
		temps,
		deps: {
			platform: "darwin",
			isMobile: false,
			vaultPath: "/Users/tom/Vault",
			home: "/Users/tom",
			deviceState: state,
			policy: VERIFIED,
			resolveExecutable: () => ({ ok: true, path: fake.binary }),
			makeTempCwd: () => {
				const dir = mkdtempSync(path.join(tmpdir(), "ac-codex-cwd-"));
				temps.push(dir);
				return dir;
			},
			removeTempCwd: (dir: string) => {
				rmSync(dir, { recursive: true, force: true });
			},
			spawn: realSpawn(),
			confirm: async () => true,
			insertAnswer: (text: string) => inserted.push(text),
			notify: (message: string) => notices.push(message),
			...overrides,
		},
		cleanup() {
			fake.cleanup();
			for (const dir of temps) rmSync(dir, { recursive: true, force: true });
		},
	};
}

const MESSAGES = [
	{ role: "system", content: "Respond in markdown." },
	{ role: "user", content: "What is compound interest? SYNTHETIC-QUESTION-1" },
];

// --- C0 (control) -----------------------------------------------------------

test("C0: default device state is OpenRouter and Codex is opted out", () => {
	assert.equal(DEFAULT_DEVICE_STATE.provider, "openrouter");
	assert.equal(DEFAULT_DEVICE_STATE.enabled, false);
	const stored = resolveDeviceState({ provider: "codex", enabled: "yes" as any });
	assert.equal(stored.provider, "codex");
	assert.equal(stored.enabled, false);
	// No device storage (mobile): cannot persist anything, defaults only.
	const mobile = createDeviceStateStore(null);
	assert.equal(mobile.writable, false);
	mobile.set({ ...DEFAULT_DEVICE_STATE, provider: "codex", enabled: true });
	assert.equal(mobile.get().provider, "openrouter");
	assert.equal(mobile.get().enabled, false);
});

test("C0: mobile and non-macOS never launch a process and OpenRouter stays default", async () => {
	const spy = recordingSpawn();
	const mobile = baseDeps({ isMobile: true, spawn: spy.spawn });
	try {
		const result = await askCodexWithPreview(mobile.deps, MESSAGES);
		assert.equal(result.status, "blocked");
		assert.equal(spy.calls.length, 0);
		assert.equal(mobile.inserted.length, 0);
		assert.match(mobile.notices.join(" "), /not available on mobile/i);
	} finally {
		mobile.cleanup();
	}
	const linux = baseDeps({ platform: "linux", spawn: spy.spawn });
	try {
		const result = await askCodexWithPreview(linux.deps, MESSAGES);
		assert.equal(result.status, "blocked");
		assert.equal(spy.calls.length, 0);
		assert.match(linux.notices.join(" "), /requires desktop macOS/i);
	} finally {
		linux.cleanup();
	}
	// Existing OpenRouter settings load unchanged and default to OpenRouter.
	const settings = resolveSettings(null);
	assert.equal(settings.apiKey, "");
	assert.equal(settings.previewContext, true);
	assert.equal(settings.requireZdr, true);
	assert.equal((DEFAULT_DEVICE_STATE as any).apiKey, undefined);
	const body = buildChatRequestBody({ model: "openrouter/auto", messages: [], stream: false });
	assert.equal(body.max_tokens, undefined);
	assert.deepEqual(body.provider, { data_collection: "deny", zdr: true });
});

// --- C1: setup advice -------------------------------------------------------

test("C1: missing CLI, API-key login, unverified isolation and bad model give advice without sending", async () => {
	const missing = evaluateCodexSetup({
		platform: "darwin",
		isMobile: false,
		enabled: true,
		model: "gpt-6.3-astra",
		effort: "auto",
		executable: { ok: false, reason: "missing" },
		versionOutput: null,
		loginOutput: null,
	});
	assert.equal(missing.ok, false);
	assert.ok(missing.issues.some((issue) => issue.code === "missing-cli"));
	assert.match(missing.advice.join(" "), /Install the official Codex CLI/);

	const apiKey = evaluateCodexSetup({
		platform: "darwin",
		isMobile: false,
		enabled: true,
		model: "gpt-6.3-astra",
		effort: "auto",
		executable: { ok: true },
		versionOutput: "codex-cli 0.177.4",
		loginOutput: "Logged in using an API key",
		policy: VERIFIED,
	});
	assert.equal(apiKey.ok, false);
	assert.equal(apiKey.login, "api-key");
	assert.ok(apiKey.issues.some((issue) => issue.code === "api-key-login"));
	assert.match(apiKey.advice.join(" "), /codex login/);
	assert.equal(classifyLogin("Logged in using ChatGPT"), "chatgpt");
	assert.equal(classifyLogin("Not logged in"), "none");
	assert.equal(classifyLogin(""), "none");

	const unverified = evaluateCodexSetup({
		platform: "darwin",
		isMobile: false,
		enabled: true,
		model: "gpt-6.3-astra",
		effort: "auto",
		executable: { ok: true },
		versionOutput: "codex-cli 0.177.4",
		loginOutput: "Logged in using ChatGPT",
		// production policy: empty allowlist
	});
	assert.equal(unverified.ok, false);
	assert.ok(unverified.issues.some((issue) => issue.code === "isolation-unverified"));
	assert.match(unverified.issues.find((i) => i.code === "isolation-unverified")!.advice, /Nothing was sent/);

	const badModel = evaluateCodexSetup({
		platform: "darwin",
		isMobile: false,
		enabled: true,
		model: "gpt-999-unknown",
		effort: "auto",
		executable: { ok: true },
		versionOutput: "codex-cli 0.177.4",
		loginOutput: "Logged in using ChatGPT",
		policy: VERIFIED,
	});
	assert.equal(badModel.ok, false);
	assert.ok(badModel.issues.some((issue) => issue.code === "unavailable-model"));

	// Nothing is launched for a blocked setup, and the refused setup never sends notes.
	const spy = recordingSpawn();
	const blocked = baseDeps({
		spawn: spy.spawn,
		deviceState: resolveDeviceState({
			enabled: true,
			provider: "codex",
			codexModel: "gpt-6.3-astra",
			effortByModel: { "gpt-6.3-astra": "auto" },
			lastSetup: { ok: false, version: "0.177.4", login: "api-key", model: "gpt-6.3-astra", effort: "auto" },
		}),
	});
	try {
		const result = await askCodexWithPreview(blocked.deps, MESSAGES);
		assert.equal(result.status, "blocked");
		assert.equal(spy.calls.length, 0);
		assert.equal(blocked.inserted.length, 0);
		assert.match(blocked.notices.join(" "), /ChatGPT/i);
	} finally {
		blocked.cleanup();
	}
});

test("C1: the manual Check setup probes only --version and login status, never a question", async () => {
	const fake = makeFakeCodex({ version: "0.177.4", login: "Logged in using ChatGPT" });
	const seen: Array<{ argv: string[] }> = [];
	try {
		const outcome = await probeCodexSetup({
			platform: "darwin",
			isMobile: false,
			enabled: true,
			model: "gpt-6.3-astra",
			effort: "auto",
			home: "/Users/tom",
			vaultPath: "/Users/tom/Vault",
			resolveExecutable: () => ({ ok: true, path: fake.binary }),
			run: async (input) => {
				seen.push({ argv: input.argv });
				const child = nodeSpawn(input.binary, input.argv, {
					cwd: input.cwd,
					env: { ...input.env, PATH: `/usr/bin:/bin` },
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => (stdout += chunk));
				child.stderr.on("data", (chunk) => (stderr += chunk));
				const status = await new Promise<number | null>((resolve) => child.on("exit", resolve));
				return { status, stdout, stderr };
			},
			env: buildCodexEnv({ home: "/Users/tom" }),
			cwd: tmpdir(),
			policy: VERIFIED,
		});
		assert.equal(outcome.ok, true);
		assert.equal(outcome.version, "0.177.4");
		assert.equal(outcome.login, "chatgpt");
		assert.deepEqual(seen.map((entry) => entry.argv), [["--version"], ["login", "status"]]);
		// The probe never carries a question or note text.
		assert.equal(seen.some((entry) => entry.argv.some((arg) => arg.includes("SYNTHETIC"))), false);
	} finally {
		fake.cleanup();
	}
});

// --- C2: cancel -------------------------------------------------------------

test("C2: closing the preview or cancelling launches no process, sends nothing and preserves the canvas", async () => {
	const spy = recordingSpawn();
	const ctx = baseDeps({ spawn: spy.spawn, confirm: async () => false });
	try {
		const result = await askCodexWithPreview(ctx.deps, MESSAGES);
		assert.equal(result.status, "cancelled");
		assert.equal(spy.calls.length, 0);
		assert.equal(ctx.inserted.length, 0);
		assert.equal(ctx.fake.records().length, 0);
	} finally {
		ctx.cleanup();
	}

	const thrown = baseDeps({
		spawn: spy.spawn,
		confirm: async () => {
			throw new Error("modal closed");
		},
	});
	try {
		const result = await askCodexWithPreview(thrown.deps, MESSAGES);
		assert.equal(result.status, "cancelled");
		assert.equal(spy.calls.length, 0);
		assert.equal(thrown.inserted.length, 0);
	} finally {
		thrown.cleanup();
	}
});

// --- C3: reviewed send with no OpenRouter key -------------------------------

test("C3: confirming with ChatGPT login and no OpenRouter key runs one isolated one-shot process and inserts only the final answer", async () => {
	const canaryText = `Synthetic canary prompt: $(touch ${path.join(tmpdir(), "ac-codex-pwned")}) \`uname -a\` "quotes"`;
	const ctx = baseDeps({
		deviceState: resolveDeviceState({
			enabled: true,
			provider: "codex",
			codexModel: "gpt-6.3-astra",
			effortByModel: { "gpt-6.3-astra": "medium" },
			lastSetup: { ok: true, version: "0.177.4", login: "chatgpt", model: "gpt-6.3-astra", effort: "medium" },
		}),
	});
	try {
		// No OpenRouter key anywhere in scope.
		const openrouterSettings = { ...DEFAULT_SETTINGS, apiKey: "" };
		assert.equal(openrouterSettings.apiKey, "");

		let shown: any;
		ctx.deps.confirm = async (preview: any) => {
			shown = preview;
			return true;
		};
		const messages = [
			{ role: "system", content: "Respond in markdown." },
			{ role: "user", content: canaryText },
		];
		const result = await askCodexWithPreview(ctx.deps, messages);
		assert.equal(result.status, "sent", result.message);
		assert.equal(ctx.inserted.length, 1);
		// Only the final answer is inserted, not commentary.
		assert.equal(ctx.inserted[0], "Synthetic final answer.");
		// Preview shows provider, model, effort, exact payload, ZDR absence.
		assert.equal(shown.providerLabel, "ChatGPT via Codex");
		assert.equal(shown.model, "gpt-6.3-astra");
		assert.equal(shown.effort, "medium");
		assert.ok(shown.messages.some((m: any) => m.content === canaryText));
		assert.match(shown.notices.join(" "), /zero-data-retention \(ZDR\) does not apply/);
		assert.equal(shown.prompt, buildCodexPrompt(messages));

		const records = ctx.fake.records();
		assert.equal(records.length, 1);
		const record = records[0];
		// Exact reviewed prompt by stdin, nothing else.
		assert.equal(record.stdin, shown.prompt);
		// Prompt never appears in argv; fixed flags only.
		assert.equal(record.argv.some((arg: string) => arg.includes("SYNTHETIC-QUESTION") || arg.includes("canary")), false);
		assert.equal(record.argv[0], "exec");
		assert.ok(record.argv.includes("--json"));
		assert.ok(record.argv.includes("--ephemeral"));
		assert.ok(record.argv.includes("--ignore-user-config"));
		assert.ok(record.argv.includes("--ignore-rules"));
		assert.ok(record.argv.includes("--skip-git-repo-check"));
		assert.equal(record.argv[record.argv.indexOf("--sandbox") + 1], "read-only");
		assert.equal(record.argv[record.argv.indexOf("-m") + 1], "gpt-6.3-astra");
		assert.ok(record.argv.includes(`model_reasoning_effort="medium"`));
		assert.equal(record.argv[record.argv.length - 1], "-");
		// Clean temporary cwd outside the vault, removed after the run.
		assert.equal(record.cwd.startsWith(tmpdir()), true);
		assert.equal(record.cwd.startsWith(ctx.deps.vaultPath), false);
		for (const dir of ctx.temps) assert.equal(existsSync(dir), false);
		// The shell metacharacters in the prompt never executed.
		assert.equal(existsSync(path.join(tmpdir(), "ac-codex-pwned")), false);
		// No OpenRouter or provider credentials reach the process.
		assert.equal(record.env.OPENROUTER_API_KEY, undefined);
		assert.equal(record.env.OPENAI_API_KEY, undefined);
		assert.equal(record.env.CODEX_ACCESS_TOKEN, undefined);
	} finally {
		ctx.cleanup();
	}
});

// --- C4: no tools / unrelated vault data ------------------------------------

test("C4: the production isolation policy is fail-closed (empty allowlist) and blocks 0.177.4 before launch", async () => {
	// Probed on codex-cli 0.177.4 (2026-12-18, Linux, empty CODEX_HOME):
	// `codex debug prompt-input` still exposes functions.exec (JS orchestration
	// over nested tools) and collaboration.spawn_agent, and `-c`/`--disable`
	// cannot remove them. So no version is attested.
	assert.deepEqual([...ISOLATION_VERIFIED_CLI_VERSIONS], []);
	assert.equal(isIsolationVerified("0.177.4"), false);
	assert.equal(isIsolationVerified("0.177.4", DEFAULT_ISOLATION_POLICY), false);
	assert.equal(parseCodexVersion("codex-cli 0.177.4"), "0.177.4");

	const spy = recordingSpawn();
	const ctx = baseDeps({
		spawn: spy.spawn,
		policy: DEFAULT_ISOLATION_POLICY,
	});
	try {
		// Even with a stored ok snapshot, the fail-closed policy refuses.
		const result = await askCodexWithPreview(ctx.deps, MESSAGES);
		assert.equal(result.status, "blocked");
		assert.equal(spy.calls.length, 0);
		assert.equal(ctx.inserted.length, 0);
		assert.match(ctx.notices.join(" "), /No demonstrated tool isolation/);
	} finally {
		ctx.cleanup();
	}

	// runCodexOnce refuses on its own too, before spawning.
	const direct = await runCodexOnce({
		binary: "/opt/homebrew/bin/codex",
		prompt: "p",
		model: "gpt-6.3-astra",
		effort: "auto",
		cwd: tmpdir(),
		env: {},
		spawn: spy.spawn,
		cliVersion: "0.177.4",
	});
	assert.equal(direct.status, "blocked");
	assert.equal(spy.calls.length, 0);
});

test("C4: a tool/command event aborts the run, kills the child and inserts nothing", async () => {
	const ctx = baseDeps({});
	ctx.fake.cleanup();
	const fake = makeFakeCodex({ mode: "tool", canary: CANARY_PATH });
	ctx.deps.resolveExecutable = () => ({ ok: true, path: fake.binary });
	try {
		const result = await askCodexWithPreview(ctx.deps, MESSAGES);
		assert.equal(result.status, "failed");
		assert.equal(ctx.inserted.length, 0);
		assert.match(ctx.notices.join(" "), /tool or command/i);
		assert.doesNotMatch(ctx.notices.join(" "), /leaked answer/);
		// The fake CLI was stopped: it never printed its "leaked answer" to us
		// after the tool event, and the record shows it was spawned once.
		assert.equal(fake.records().length, 1);
	} finally {
		fake.cleanup();
		ctx.cleanup();
	}
});

// --- C5: provider-specific controls -----------------------------------------

test("C5: switching providers keeps OpenRouter settings, zero output tokens means default, Codex has no token flag, per-model effort sticks", () => {
	// OpenRouter: maxResponseTokens 0 omits max_tokens (provider default).
	const zero = buildChatRequestBody({
		model: "openrouter/auto",
		messages: [],
		stream: false,
		maxResponseTokens: 0,
	});
	assert.equal("max_tokens" in zero, false);
	const set = buildChatRequestBody({
		model: "openrouter/auto",
		messages: [],
		stream: false,
		maxResponseTokens: 512,
	});
	assert.equal(set.max_tokens, 512);

	// Switching provider in device state never touches synced OpenRouter settings.
	let state = resolveDeviceState({ enabled: true, provider: "openrouter" });
	state = setProvider(state, "codex");
	assert.equal(state.provider, "codex");
	assert.equal(state.enabled, true);
	state = setProvider(state, "openrouter");
	assert.equal(state.provider, "openrouter");

	// Each Codex model retains its own effort choice.
	state = setEffortForModel(state, "gpt-6.3-astra", "high");
	state = setEffortForModel(state, "gpt-6.2-sol", "low");
	assert.equal(effortForModel(state, "gpt-6.3-astra"), "high");
	assert.equal(effortForModel(state, "gpt-6.2-sol"), "low");
	assert.equal(effortForModel(state, "gpt-6.2-sol"), "low");
	// An unsupported effort is ignored, not stored.
	state = setEffortForModel(state, "gpt-6.2-sol", "ultra" as any);
	assert.equal(effortForModel(state, "gpt-6.2-sol"), "low");
	assert.deepEqual(supportedEffortsFor("gpt-6.3-astra"), ["auto", "low", "medium", "high"]);
	assert.equal(isEffortSupported("gpt-6.3-astra", "high"), true);
	assert.equal(isEffortSupported("gpt-6.3-astra", "extreme"), false);
	assert.equal(isSupportedCodexModel("gpt-6.3-astra"), true);
	assert.equal(isSupportedCodexModel("gpt-4o"), false);
	assert.deepEqual([...CODEX_MODEL_IDS], ["gpt-6.3-astra", "gpt-6.2-sol"]);

	// Codex argv: no max-token flag, no invented output flag; Auto omits effort.
	const autoArgv = buildCodexArgv({ model: "gpt-6.3-astra", effort: "auto", cwd: "/tmp/x" });
	assert.equal(autoArgv.some((arg) => /max_tokens|max-output|max_output/i.test(arg)), false);
	assert.equal(autoArgv.some((arg) => arg.includes("model_reasoning_effort")), false);
	const highArgv = buildCodexArgv({ model: "gpt-6.3-astra", effort: "high", cwd: "/tmp/x" });
	assert.ok(highArgv.includes(`model_reasoning_effort="high"`));
	assert.throws(() => buildCodexArgv({ model: "gpt-4o", effort: "high", cwd: "/tmp/x" }), /Unsupported Codex model/);
	assert.throws(() => buildCodexArgv({ model: "gpt-6.3-astra", effort: "max" as any, cwd: "/tmp/x" }), /Unsupported reasoning effort/);

	// Device state round-trips through device-local storage, not vault settings.
	const storage = createMemoryStorage();
	const store = createDeviceStateStore(storage);
	assert.equal(store.get().provider, "openrouter");
	store.set({ ...store.get(), enabled: true, provider: "codex", codexModel: "gpt-6.2-sol" });
	assert.equal(store.get().provider, "codex");
	const raw = JSON.parse(storage.getItem(DEVICE_STATE_KEY)!);
	assert.equal(raw.provider, "codex");
	assert.equal(raw.codexModel, "gpt-6.2-sol");
});

// --- C6: interruption and failure handling ----------------------------------

test("C6: cancellation and timeout kill the child, discard incomplete output and never retry", async () => {
	const fake = makeFakeCodex({ mode: "hang" });
	try {
		const controller = new AbortController();
		const spawned: CodexChild[] = [];
		const promise = runCodexOnce({
			binary: fake.binary,
			prompt: "synthetic question",
			model: "gpt-6.3-astra",
			effort: "auto",
			cwd: tmpdir(),
			env: buildCodexEnv({ home: "/tmp" }),
			spawn: realSpawn(),
			cliVersion: "0.177.4",
			policy: VERIFIED,
			timeoutMs: 5000,
			signal: controller.signal,
			onSpawn: (child) => spawned.push(child),
		});
		// Cancel once the child has emitted its partial answer.
		setTimeout(() => controller.abort(), 150);
		const cancelled = await promise;
		assert.equal(cancelled.status, "cancelled");
		assert.equal(cancelled.text, undefined);
		assert.equal(cancelled.discarded, true);
		assert.equal(fake.records().length, 1);
		const pid = fake.records()[0].pid;
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.throws(() => process.kill(pid, 0), `child ${pid} should be gone`);

		// Timeout behaves the same way.
		const timed = await runCodexOnce({
			binary: fake.binary,
			prompt: "synthetic question",
			model: "gpt-6.3-astra",
			effort: "auto",
			cwd: tmpdir(),
			env: buildCodexEnv({ home: "/tmp" }),
			spawn: realSpawn(),
			cliVersion: "0.177.4",
			policy: VERIFIED,
			timeoutMs: 200,
		});
		assert.equal(timed.status, "timeout");
		assert.equal(timed.text, undefined);
		assert.equal(timed.discarded, true);
	} finally {
		fake.cleanup();
	}
});

test("C6: quota, malformed events, missing final answer and oversized output are sanitized and discarded", async () => {
	const run = (mode: string, extra: Record<string, unknown> = {}) => {
		const fake = makeFakeCodex({ mode, ...extra });
		const promise = runCodexOnce({
			binary: fake.binary,
			prompt: "synthetic question",
			model: "gpt-6.3-astra",
			effort: "auto",
			cwd: tmpdir(),
			env: buildCodexEnv({ home: "/tmp" }),
			spawn: realSpawn(),
			cliVersion: "0.177.4",
			policy: VERIFIED,
			timeoutMs: 5000,
			maxOutputBytes: extra.maxOutputBytes as number | undefined,
		});
		return promise.then((result) => {
			fake.cleanup();
			return result;
		});
	};

	const quota = await run("quota");
	assert.equal(quota.status, "quota");
	assert.equal(quota.text, undefined);
	assert.match(quota.message, /usage or quota/i);
	assert.doesNotMatch(quota.message, /someone@example\.com/);

	const malformed = await run("malformed");
	assert.equal(malformed.status, "malformed");
	assert.equal(malformed.text, undefined);
	assert.equal(malformed.discarded, true);
	assert.doesNotMatch(malformed.message, /not json at all/);

	const partial = await run("partial");
	assert.equal(partial.status, "malformed");
	assert.equal(partial.text, undefined);
	assert.doesNotMatch(partial.message, /half answer/);

	const nofinal = await run("nofinal");
	assert.equal(nofinal.status, "malformed");
	assert.equal(nofinal.text, undefined);

	const big = await run("big", { maxOutputBytes: 4096 });
	assert.equal(big.status, "output-limit");
	assert.equal(big.text, undefined);
	assert.equal(big.discarded, true);

	const failed = await run("fail");
	assert.equal(failed.status, "malformed");
	assert.doesNotMatch(failed.message, /sk-test-secret/);
});

test("C6: a failed or cancelled Codex run never falls back to OpenRouter and leaves source notes alone", async () => {
	const ctx = baseDeps({ confirm: async () => true });
	try {
		ctx.fake.cleanup();
		const fake = makeFakeCodex({ mode: "quota" });
		ctx.deps.resolveExecutable = () => ({ ok: true, path: fake.binary });
		const result = await askCodexWithPreview(ctx.deps, MESSAGES);
		assert.equal(result.status, "failed");
		assert.equal(ctx.inserted.length, 0);
		assert.doesNotMatch(ctx.notices.join(" "), /someone@example\.com/);
		// No network/OpenRouter transport path is reachable from this module.
		const askSource = readFileSync(path.join(TESTS_DIR, "..", "src", "codex", "ask.ts"), "utf8");
		assert.equal(/fetch\(|requestUrl\(|createOpenRouterClient/.test(askSource), false);
		assert.equal(/insertAnswer\(result\.text\)/.test(askSource), true);
	} finally {
		ctx.cleanup();
	}
});

// --- Executable resolution and environment ----------------------------------

test("C4: the executable must be a trusted local binary outside the vault", () => {
	const home = "/Users/tom";
	const inHome = resolveCodexExecutable({
		home,
		vaultPath: "/Users/tom/Vault",
		probe: (candidate) =>
			candidate === "/opt/homebrew/bin/codex"
				? { realPath: "/opt/homebrew/Cellar/codex/bin/codex", isFile: true, isExecutable: true }
				: null,
	});
	// A symlink escaping to an untrusted dir is refused.
	assert.equal(inHome.ok, false);
	assert.equal(inHome.reason, "untrusted-location");

	const insideVault = resolveCodexExecutable({
		home,
		vaultPath: "/Users/tom/Vault",
		trustedDirs: ["/Users/tom/Vault/.obsidian/bin"],
		probe: () => ({ realPath: "/Users/tom/Vault/.obsidian/bin/codex", isFile: true, isExecutable: true }),
	});
	assert.equal(insideVault.ok, false);
	assert.equal(insideVault.reason, "inside-vault");

	const missing = resolveCodexExecutable({ home, vaultPath: "/Users/tom/Vault", probe: () => null });
	assert.equal(missing.ok, false);
	assert.equal(missing.reason, "missing");

	const ok = resolveCodexExecutable({
		home,
		vaultPath: "/Users/tom/Vault",
		probe: (candidate) =>
			candidate === "/opt/homebrew/bin/codex"
				? { realPath: "/opt/homebrew/bin/codex", isFile: true, isExecutable: true }
				: null,
	});
	assert.equal(ok.ok, true);
	assert.equal(ok.path, "/opt/homebrew/bin/codex");
});

test("C4: the child environment is allowlisted and strips every key, token and proxy override", () => {
	const env = buildCodexEnv({
		home: "/Users/tom",
		baseEnv: {
			OPENAI_API_KEY: "sk-test-should-not-pass",
			OPENROUTER_API_KEY: "sk-or-v1-should-not-pass",
			CODEX_ACCESS_TOKEN: "token-should-not-pass",
			ANTHROPIC_API_KEY: "nope",
			HTTP_PROXY: "http://evil",
			HTTPS_PROXY: "http://evil",
			PATH: "/evil/bin:/usr/bin",
			HOME: "/Users/attacker",
			CODEX_HOME: "/tmp/evil",
			TZ: "Europe/London",
		},
	});
	assert.deepEqual(Object.keys(env).sort(), ["CODEX_HOME", "HOME", "LANG", "PATH", "TERM", "TZ"]);
	assert.equal(env.PATH, "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
	assert.equal(env.HOME, "/Users/tom");
	assert.equal(env.CODEX_HOME, "/Users/tom/.codex");
	for (const forbidden of ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "CODEX_ACCESS_TOKEN", "ANTHROPIC_API_KEY", "HTTP_PROXY", "HTTPS_PROXY"]) {
		assert.equal(forbidden in env, false, `${forbidden} must not reach the child`);
	}
});

test("C2: the Codex preview is exact and does not leak into argv", () => {
	const preview = buildCodexPreview(MESSAGES, "gpt-6.3-astra", "auto");
	assert.equal(preview.prompt, "[system]\nRespond in markdown.\n\n[user]\nWhat is compound interest? SYNTHETIC-QUESTION-1\n");
	assert.equal(preview.truncated, false);
	assert.ok(preview.tokenCount > 0);
	assert.equal(preview.notices.length, 2);
	assert.match(preview.notices[1], /managed by Codex/);
});

test("C1: setup evaluation from a stored snapshot does not launch anything", () => {
	let spawns = 0;
	const state = resolveDeviceState({
		enabled: true,
		provider: "codex",
		codexModel: "gpt-6.3-astra",
		lastSetup: { ok: true, version: "0.177.4", login: "chatgpt", model: "gpt-6.3-astra", effort: "auto" },
	});
	const ok = evaluateStoredSetup(state, {
		platform: "darwin",
		isMobile: false,
		vaultPath: "/Users/tom/Vault",
		resolveExecutable: () => {
			spawns++;
			return { ok: true, path: "/opt/homebrew/bin/codex" };
		},
		policy: VERIFIED,
	});
	assert.equal(ok.ok, true);
	assert.equal(spawns, 1);
	// Nothing ran during evaluation: only the resolver was consulted.
	assert.equal(state.lastSetup?.login, "chatgpt");

	// Without a stored snapshot, setup is not ok and asks for Check setup.
	const fresh = resolveDeviceState({ enabled: true, provider: "codex", codexModel: "gpt-6.3-astra" });
	const notReady = evaluateStoredSetup(fresh, {
		platform: "darwin",
		isMobile: false,
		vaultPath: "/Users/tom/Vault",
		resolveExecutable: () => ({ ok: true, path: "/opt/homebrew/bin/codex" }),
		policy: VERIFIED,
	});
	assert.equal(notReady.ok, false);
});

test("C0: Codex code paths stay out of the synced settings and add no packages", () => {
	const defaults = readFileSync(path.join(TESTS_DIR, "..", "src", "settings", "defaults.ts"), "utf8");
	assert.equal(/codex/i.test(defaults), false, "provider/executable selection must not live in synced settings");
	const pkg = JSON.parse(readFileSync(path.join(TESTS_DIR, "..", "package.json"), "utf8"));
	assert.deepEqual(Object.keys(pkg.dependencies), ["monkey-around"]);
	const ask = readFileSync(path.join(TESTS_DIR, "..", "src", "codex", "ask.ts"), "utf8");
	assert.match(ask, /vaultPath/);
	assert.match(ask, /new card/);
});

// --- Integration wiring ------------------------------------------------------

test("C2/C1: the preview modal shows provider, model, effort, truncation and notices; settings expose Check setup and hide it on mobile", () => {
	const modal = readFileSync(path.join(TESTS_DIR, "..", "src", "modals", "PreviewModal.ts"), "utf8");
	assert.match(modal, /Provider: \$\{this\.preview\.providerLabel\}/);
	assert.match(modal, /Effort: \$\{this\.preview\.effort\}/);
	assert.match(modal, /this\.preview\.truncated/);
	assert.match(modal, /this\.preview\.notices/);
	const settings = readFileSync(path.join(TESTS_DIR, "..", "src", "settings", "SettingsTab.ts"), "utf8");
	assert.match(settings, /ChatGPT via Codex \(macOS, this device\)/);
	assert.match(settings, /Platform\.isMobile/);
	assert.match(settings, /Check setup/);
	assert.match(settings, /probeCodexSetup\(/);
	assert.match(settings, /CODEX_MODEL_SPECS/);
	assert.match(settings, /supportedEffortsFor\(/);
	assert.match(settings, /reasoning effort/i);
	// Synced settings do not gain Codex provider/executable fields.
	const defaults = readFileSync(path.join(TESTS_DIR, "..", "src", "settings", "defaults.ts"), "utf8");
	assert.equal(/codex/i.test(defaults), false);
});

test("C5: every OpenRouter send path refuses while Codex is selected instead of silently using OpenRouter", () => {
	const api = readFileSync(path.join(TESTS_DIR, "..", "src", "llm", "pluginApi.ts"), "utf8");
	assert.match(api, /export function assertOpenRouterForAction/);
	// Both send entry points guard before any request.
	const guards = api.match(/assertOpenRouterForAction\(\);/g) || [];
	assert.equal(guards.length, 2, "expected the guard call in both send paths");
	assert.match(api, /Switch this device back to OpenRouter/);
	assert.match(api, /nothing was sent to another provider/);
	assert.match(api, /deviceState\.get\(\)\.provider === "codex"/);
});

test("C2/C3/C6: the plugin Ask AI Codex branch previews before creating any card, inserts only on answer, and unload cancels runs", () => {
	const noteGenerator = readFileSync(path.join(TESTS_DIR, "..", "src", "actions", "canvasNodeMenuActions", "noteGenerator.ts"), "utf8");
	const codexBranch = noteGenerator.indexOf("if (isCodexProvider())");
	assert.ok(codexBranch > 0, "noteGenerator must branch on the device provider");
	const placeholder = noteGenerator.indexOf("Calling AI");
	assert.ok(codexBranch < placeholder, "the Codex branch must run before any placeholder card is created");
	assert.match(noteGenerator, /askCodexWithPreview\(/);
	assert.match(noteGenerator, /confirmPreview\(app, codexPreviewForModal\(codexPreview\)\)/);
	assert.match(noteGenerator, /insertAnswer: \(text: string\)/);
	assert.match(noteGenerator, /signal: controller\.signal/);
	assert.match(noteGenerator, /export function cancelActiveCodexRuns/);
	const plugin = readFileSync(path.join(TESTS_DIR, "..", "src", "AugmentedCanvasPlugin.ts"), "utf8");
	assert.match(plugin, /cancelActiveCodexRuns\(\)/);
	// No Codex placeholder/streaming into a card: answer is created after the run.
	assert.doesNotMatch(noteGenerator, /created\.setText\(.*delta/);
});
