// Ask AI through the local Codex CLI: reviewed preview, then one isolated
// one-shot run. Nothing is launched before the user confirms; only the final
// answer is handed back for insertion; a failure never falls back to OpenRouter.

import {
	CODEX_OUTPUT_NOTICE,
	DEFAULT_ISOLATION_POLICY,
	ZDR_NOTICE,
	buildCodexEnv,
	buildCodexPrompt,
	sanitizeCodexStatus,
	type Effort,
	type IsolationPolicy,
	type PromptMessage,
} from "./policy.ts";
import { effortForModel, type CodexDeviceState } from "./deviceState.ts";
import { evaluateCodexSetup } from "./setup.ts";
import { runCodexOnce, type SpawnCodex } from "./runner.ts";
import { estimateMessagesTokens } from "../llm/tokenizer.ts";
import type { ChatMessage } from "../llm/openrouterClient.ts";
import type { SendPreview } from "../privacy/preview.ts";

export interface CodexPreview {
	provider: "codex";
	providerLabel: "ChatGPT via Codex";
	model: string;
	effort: Effort;
	messages: PromptMessage[];
	/** Exact string written to the CLI's stdin. */
	prompt: string;
	tokenCount: number;
	truncated: boolean;
	notices: string[];
}

export function buildCodexPreview(
	messages: PromptMessage[],
	model: string,
	effort: Effort,
	options: { truncated?: boolean } = {}
): CodexPreview {
	const clean = messages.map((message) => ({
		role: message.role,
		content: message.content,
	}));
	return {
		provider: "codex",
		providerLabel: "ChatGPT via Codex",
		model,
		effort,
		messages: clean,
		prompt: buildCodexPrompt(clean),
		tokenCount: estimateMessagesTokens(clean as any),
		truncated: options.truncated === true,
		notices: [ZDR_NOTICE, CODEX_OUTPUT_NOTICE],
	};
}

/** Convert a Codex preview to the modal's preview shape (same exact fields). */
export function codexPreviewForModal(preview: CodexPreview): SendPreview {
	return {
		model: preview.model,
		messages: preview.messages as unknown as ChatMessage[],
		tokenCount: preview.tokenCount,
		contextLimit: 0,
		percentOfContext: 0,
		chars: preview.messages.reduce((total, m) => total + m.content.length, 0),
		providerLabel: preview.providerLabel,
		effort: preview.effort,
		truncated: preview.truncated,
		notices: preview.notices,
		prompt: preview.prompt,
	};
}

export interface AskCodexDeps {
	platform: string;
	isMobile: boolean;
	vaultPath: string;
	home: string;
	deviceState: CodexDeviceState;
	policy?: IsolationPolicy;
	resolveExecutable: () => { ok: boolean; path?: string; reason?: string };
	/** Create a fresh temporary working directory outside the vault. */
	makeTempCwd: () => string;
	removeTempCwd: (dir: string) => void;
	spawn: SpawnCodex;
	confirm: (preview: CodexPreview) => Promise<boolean> | boolean;
	insertAnswer: (text: string) => void;
	notify: (message: string) => void;
	signal?: AbortSignal;
	timeoutMs?: number;
	maxOutputBytes?: number;
}

export interface AskCodexResult {
	status: "sent" | "cancelled" | "blocked" | "failed";
	message: string;
}

/** Re-check setup from the last manual Check setup result (no probe, no spawn). */
export function evaluateStoredSetup(
	state: CodexDeviceState,
	input: {
		platform: string;
		isMobile: boolean;
		vaultPath: string;
		resolveExecutable: () => { ok: boolean; path?: string; reason?: string };
		policy?: IsolationPolicy;
	}
) {
	const model = state.codexModel;
	const effort = effortForModel(state, model);
	const last = state.lastSetup;
	return evaluateCodexSetup({
		platform: input.platform,
		isMobile: input.isMobile,
		enabled: state.enabled,
		model,
		effort,
		executable: input.resolveExecutable(),
		versionOutput: last?.version ? `codex-cli ${last.version}` : null,
		loginOutput:
			last?.login === "chatgpt"
				? "Logged in using ChatGPT"
				: last?.login === "api-key"
					? "Logged in using API key"
					: last?.login === "none"
						? "Not logged in"
						: null,
		policy: input.policy || DEFAULT_ISOLATION_POLICY,
	});
}

export async function askCodexWithPreview(
	deps: AskCodexDeps,
	messages: PromptMessage[],
	options: { truncated?: boolean } = {}
): Promise<AskCodexResult> {
	const block = (message: string): AskCodexResult => {
		const sanitized = sanitizeCodexStatus(message);
		deps.notify(sanitized);
		return { status: "blocked", message: sanitized };
	};

	if (deps.isMobile) {
		return block(
			"ChatGPT via Codex is not available on mobile. OpenRouter remains available."
		);
	}
	if (deps.platform !== "darwin") {
		return block("ChatGPT via Codex requires desktop macOS. OpenRouter remains available.");
	}
	if (!deps.deviceState.enabled) {
		return block("Enable ChatGPT (Codex) on this Mac in the plugin settings first.");
	}

	const policy = deps.policy || DEFAULT_ISOLATION_POLICY;
	const setup = evaluateStoredSetup(deps.deviceState, {
		platform: deps.platform,
		isMobile: deps.isMobile,
		vaultPath: deps.vaultPath,
		resolveExecutable: deps.resolveExecutable,
		policy,
	});
	if (!setup.ok) {
		return block(
			`ChatGPT (Codex) is not ready: ${setup.issues
				.map((issue) => issue.message)
				.join(" ")} ${setup.advice.join(" ")}`
		);
	}
	const executable = deps.resolveExecutable();
	if (!executable.ok || !executable.path) {
		return block("Codex CLI could not be resolved. Run Check setup again.");
	}
	if (deps.signal?.aborted) {
		return { status: "cancelled", message: "Cancelled. Nothing was sent." };
	}

	const model = deps.deviceState.codexModel;
	const effort = effortForModel(deps.deviceState, model);
	const preview = buildCodexPreview(messages, model, effort, {
		truncated: options.truncated === true,
	});
	let approved = false;
	try {
		approved = (await deps.confirm(preview)) === true;
	} catch {
		approved = false;
	}
	if (!approved) {
		// Cancel or close: no process, no send, original canvas preserved.
		return { status: "cancelled", message: "Cancelled. Nothing was sent." };
	}

	// Fail closed before creating anything: no verified isolation, no launch.
	if (!policy.verifiedCliVersions.includes(setup.version || "")) {
		return block(
			`Blocked: no demonstrated tool isolation for Codex CLI ${setup.version || "unknown"}. Nothing was launched.`
		);
	}

	let cwd: string;
	try {
		cwd = deps.makeTempCwd();
	} catch {
		return block("Could not create a clean temporary directory. Nothing was sent.");
	}
	if (deps.vaultPath && isInside(deps.vaultPath, cwd)) {
		deps.removeTempCwd(cwd);
		return block("Refused to run inside the vault. Nothing was sent.");
	}

	try {
		const env = buildCodexEnv({ home: deps.home });
		const result = await runCodexOnce({
			binary: executable.path,
			prompt: preview.prompt,
			model,
			effort,
			cwd,
			env,
			spawn: deps.spawn,
			cliVersion: setup.version,
			policy,
			timeoutMs: deps.timeoutMs,
			maxOutputBytes: deps.maxOutputBytes,
			signal: deps.signal,
		});
		if (result.status === "ok" && result.text) {
			// Only the final answer is inserted, in a new card.
			deps.insertAnswer(result.text);
			return { status: "sent", message: "Codex answer inserted." };
		}
		const message = sanitizeCodexStatus(result.message || "Codex run failed. Nothing was inserted.");
		deps.notify(message);
		return {
			status: result.status === "cancelled" ? "cancelled" : result.status === "blocked" ? "blocked" : "failed",
			message,
		};
	} finally {
		try {
			deps.removeTempCwd(cwd);
		} catch {
			// best effort cleanup
		}
	}
}

function isInside(parent: string, child: string): boolean {
	const base = parent.replace(/\/+$/, "");
	const full = child.replace(/\/+$/, "");
	return full === base || full.startsWith(`${base}/`);
}
