// Setup check for ChatGPT via Codex. Only the manual "Check setup" action
// probes the CLI (version + login status); it never sends a question, never
// reads vault content and never falls back to OpenRouter. Any failure returns
// actionable advice and leaves notes untouched.

import {
	CODEX_MODEL_IDS,
	DEFAULT_ISOLATION_POLICY,
	isEffortSupported,
	isIsolationVerified,
	isSupportedCodexModel,
	parseCodexVersion,
	sanitizeCodexStatus,
	type Effort,
	type IsolationPolicy,
} from "./policy.ts";

export type SetupIssueCode =
	| "mobile"
	| "not-macos"
	| "not-opted-in"
	| "missing-cli"
	| "untrusted-cli"
	| "unsupported-version"
	| "isolation-unverified"
	| "api-key-login"
	| "not-logged-in"
	| "unavailable-model"
	| "unsupported-effort";

export interface SetupIssue {
	code: SetupIssueCode;
	message: string;
	advice: string;
}

export interface SetupEvaluationInput {
	/** Node/Obsidian platform: only "darwin" is supported. */
	platform: string;
	isMobile: boolean;
	/** Device-local opt-in flag. */
	enabled: boolean;
	model: string;
	effort: Effort;
	/** Version string from `codex --version`, or null when the CLI is missing. */
	versionOutput?: string | null;
	/** Login status output from `codex login status`, or null when not probed. */
	loginOutput?: string | null;
	/** Executable resolution result. */
	executable?: { ok: boolean; reason?: string };
	policy?: IsolationPolicy;
}

export interface SetupResult {
	ok: boolean;
	version: string | null;
	login: "chatgpt" | "api-key" | "none" | "unknown";
	issues: SetupIssue[];
	advice: string[];
}

export const SETUP_ADVICE = {
	install:
		"Install the official Codex CLI on this Mac (npm install -g @openai/codex, or brew install codex), then run Check setup again.",
	login:
		"Run `codex login` in Terminal and sign in with your ChatGPT account, then run Check setup again in the plugin settings.",
	apiKey:
		"This plugin only uses a ChatGPT login. Run `codex login` and choose ChatGPT sign-in; an API-key login is refused, and nothing was sent.",
	model: `Choose a supported Codex model (${CODEX_MODEL_IDS.join(", ")}) in settings.`,
	effort: "Choose Auto or an effort this model supports in settings.",
	noZdr: "ChatGPT/Codex privacy terms apply; OpenRouter zero-data-retention does not apply.",
} as const;

export type LoginKind = SetupResult["login"];

/** Classify `codex login status` output. ChatGPT is the only accepted login. */
export function classifyLogin(
	loginOutput: string | null | undefined
): LoginKind {
	if (loginOutput === null || loginOutput === undefined) return "none";
	const text = String(loginOutput).toLowerCase();
	if (!text.trim()) return "none";
	if (/\bnot logged in\b|\bno login\b|\bsigned out\b|\bnot signed in\b/.test(text)) {
		return "none";
	}
	if (/api[\s_-]*key|openai_api_key|access token|with-access-token/.test(text)) {
		return "api-key";
	}
	if (/logged in using chatgpt|chatgpt/.test(text)) return "chatgpt";
	return "unknown";
}

/** Build the setup result from probe output, without launching anything. */
export function evaluateCodexSetup(input: SetupEvaluationInput): SetupResult {
	const issues: SetupIssue[] = [];
	const add = (code: SetupIssueCode, message: string, advice: string) =>
		issues.push({ code, message, advice });

	const version = parseCodexVersion(input.versionOutput || undefined);
	const login = classifyLogin(input.loginOutput);

	if (input.isMobile) {
		add(
			"mobile",
			"ChatGPT via Codex is not available on mobile.",
			"ChatGPT via Codex runs a local process and requires desktop macOS. OpenRouter remains available."
		);
	} else if (input.platform !== "darwin") {
		add(
			"not-macos",
			"ChatGPT via Codex requires macOS.",
			"ChatGPT via Codex is only enabled on macOS desktops. OpenRouter remains the default and still works."
		);
	} else {
		if (!input.enabled) {
			add(
				"not-opted-in",
				"ChatGPT via Codex is not enabled on this Mac.",
				"Opt in to ChatGPT (Codex) in the plugin settings on this device, then run Check setup."
			);
		}
		if (input.executable && !input.executable.ok) {
			const reason = input.executable.reason;
			if (reason === "untrusted-location" || reason === "inside-vault" || reason === "not-a-file") {
				add(
					"untrusted-cli",
					"Codex executable is not in a trusted location outside the vault.",
					"Install the official Codex CLI into /opt/homebrew/bin, /usr/local/bin or ~/.local/bin (outside the vault)."
				);
			} else if (reason === "not-executable") {
				add(
					"missing-cli",
					"The Codex executable is not executable.",
					SETUP_ADVICE.install
				);
			} else {
				add("missing-cli", "Codex CLI was not found.", SETUP_ADVICE.install);
			}
		}
		if (!input.versionOutput || !version) {
			if (!issues.some((issue) => issue.code === "missing-cli")) {
				add("missing-cli", "Codex CLI version could not be read.", SETUP_ADVICE.install);
			}
		} else if (login === "api-key") {
			add("api-key-login", "Codex is signed in with an API key, not ChatGPT.", SETUP_ADVICE.apiKey);
		} else if (login !== "chatgpt") {
			add("not-logged-in", "Codex is not signed in with a ChatGPT account.", SETUP_ADVICE.login);
		}
		if (version && !isIsolationVerified(version, input.policy || DEFAULT_ISOLATION_POLICY)) {
			add(
				"isolation-unverified",
				`No demonstrated tool isolation for Codex CLI ${version}.`,
				`Codex CLI ${version} is not verified to deny tools, file reads, shell, browsing and subagents, so the ChatGPT provider refuses to send notes on this CLI. Nothing was sent.`
			);
		}
		if (!isSupportedCodexModel(input.model)) {
			add("unavailable-model", `Model ${input.model} is not available for Codex.`, SETUP_ADVICE.model);
		} else if (!isEffortSupported(input.model, input.effort)) {
			add(
				"unsupported-effort",
				`Reasoning effort ${input.effort} is not supported by ${input.model}.`,
				SETUP_ADVICE.effort
			);
		}
	}

	return {
		ok: issues.length === 0,
		version,
		login,
		issues,
		advice: dedupe(issues.map((issue) => issue.advice)),
	};
}

function dedupe(values: string[]): string[] {
	return [...new Set(values)];
}

export interface ProbeResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Injected probe runner. Real implementation spawns with a shell: false. */
export type ProbeRunner = (input: {
	binary: string;
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	timeoutMs: number;
}) => Promise<ProbeResult>;

export interface ProbeSetupInput {
	platform: string;
	isMobile: boolean;
	enabled: boolean;
	model: string;
	effort: Effort;
	home: string;
	vaultPath: string;
	resolveExecutable: () => { ok: boolean; path?: string; reason?: string };
	run: ProbeRunner;
	env: Record<string, string>;
	cwd: string;
	policy?: IsolationPolicy;
}

export interface ProbeSetupOutcome extends SetupResult {
	/** Sanitized one-line summary for a Notice. */
	summary: string;
	issues: SetupIssue[];
}

/**
 * Manual Check setup: resolve the executable, then run only `--version` and
 * `login status` (no question, no prompt, no vault content).
 */
export async function probeCodexSetup(
	input: ProbeSetupInput
): Promise<ProbeSetupOutcome> {
	const resolved = input.resolveExecutable();
	const base = {
		platform: input.platform,
		isMobile: input.isMobile,
		enabled: input.enabled,
		model: input.model,
		effort: input.effort,
		executable: resolved,
		policy: input.policy,
		versionOutput: null as string | null,
		loginOutput: null as string | null,
	};
	// Do not run anything when the platform, opt-in or executable already fails.
	if (input.isMobile || input.platform !== "darwin" || !resolved.ok || !resolved.path) {
		return finish(evaluateCodexSetup(base));
	}
	try {
		const versionProbe = await input.run({
			binary: resolved.path,
			argv: ["--version"],
			env: input.env,
			cwd: input.cwd,
			timeoutMs: 10_000,
		});
		base.versionOutput = versionProbe.stdout || versionProbe.stderr || "";
	} catch {
		base.versionOutput = null;
	}
	if (base.versionOutput) {
		try {
			const loginProbe = await input.run({
				binary: resolved.path,
				argv: ["login", "status"],
				env: input.env,
				cwd: input.cwd,
				timeoutMs: 10_000,
			});
			// Only the status line is used; raw CLI errors never reach a Notice.
			base.loginOutput = loginProbe.status === 0 || loginProbe.stdout ? loginProbe.stdout : "";
		} catch {
			base.loginOutput = "";
		}
	}
	return finish(evaluateCodexSetup(base));
}

function finish(result: SetupResult): ProbeSetupOutcome {
	const summary = result.ok
		? `Codex setup OK: CLI ${result.version}, ChatGPT login.`
		: sanitizeCodexStatus(
				`Codex setup blocked: ${result.issues.map((issue) => issue.message).join(" ")}`
			);
	return { ...result, summary };
}
