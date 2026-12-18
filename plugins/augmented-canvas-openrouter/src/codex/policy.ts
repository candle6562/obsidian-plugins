// ChatGPT via the local Codex CLI: fixed policy, argv, environment and the
// fail-closed isolation gate. Pure TypeScript, no Obsidian and no node builtin
// imports, so it runs under `node --test` with no credentials or paid calls.
//
// The production isolation allowlist is deliberately EMPTY. See README
// "ChatGPT via Codex (macOS)" and evidence/gate-mac.md: no CLI version has
// demonstrated that the model cannot read files, run commands, browse or spawn
// subagents under this argv, so the provider refuses to launch until one does.

export type Provider = "openrouter" | "codex";
export type Effort = "auto" | "low" | "medium" | "high";

export interface CodexModelSpec {
	id: string;
	label: string;
	efforts: readonly Exclude<Effort, "auto">[];
}

/** Only these two models are ever allowed; anything else is unavailable. */
export const CODEX_MODEL_SPECS: readonly CodexModelSpec[] = [
	{
		id: "gpt-6.3-astra",
		label: "GPT-6.3 Astra",
		efforts: ["low", "medium", "high"],
	},
	{
		id: "gpt-6.2-sol",
		label: "GPT-6.2 Sol",
		efforts: ["low", "medium", "high"],
	},
];

export const CODEX_MODEL_IDS: readonly string[] = CODEX_MODEL_SPECS.map(
	(spec) => spec.id
);

export const DEFAULT_CODEX_MODEL = "gpt-6.3-astra";

export function isSupportedCodexModel(model: string | undefined): boolean {
	return typeof model === "string" && CODEX_MODEL_IDS.includes(model.trim());
}

/** Auto plus the efforts the model actually supports. */
export function supportedEffortsFor(model: string | undefined): Effort[] {
	const spec = CODEX_MODEL_SPECS.find((candidate) => candidate.id === model);
	if (!spec) return ["auto"];
	return ["auto", ...spec.efforts];
}

export function isEffortSupported(
	model: string | undefined,
	effort: string | undefined
): boolean {
	if (typeof effort !== "string") return false;
	return supportedEffortsFor(model).includes(effort as Effort);
}

export interface IsolationPolicy {
	/** CLI versions that have a demonstrated, tool-free isolation result. */
	verifiedCliVersions: readonly string[];
}

/**
 * Fail-closed default: nothing verified. Adding a version here requires a real
 * Mac run with a synthetic canary proving no filesystem, shell, browser or
 * subagent tools are reachable (see README smoke test).
 */
export const ISOLATION_VERIFIED_CLI_VERSIONS: readonly string[] = [];

export const DEFAULT_ISOLATION_POLICY: IsolationPolicy = {
	verifiedCliVersions: ISOLATION_VERIFIED_CLI_VERSIONS,
};

export function parseCodexVersion(output: string | undefined): string | null {
	const match = String(output || "").match(/\b(\d+\.\d+\.\d+)\b/);
	return match ? match[1] : null;
}

export function isIsolationVerified(
	version: string | null | undefined,
	policy: IsolationPolicy = DEFAULT_ISOLATION_POLICY
): boolean {
	if (!version) return false;
	return policy.verifiedCliVersions.includes(version);
}

// --- Trusted executable resolution -----------------------------------------
// The executable is resolved from a fixed allowlist of local directories,
// never from synced settings or the vault, and never through a shell.

export function trustedCodexDirs(home: string): string[] {
	return [
		"/opt/homebrew/bin",
		"/usr/local/bin",
		`${home}/.local/bin`,
		`${home}/.npm-global/bin`,
		`${home}/.bun/bin`,
	];
}

export interface PathProbe {
	/** Canonical path (symlinks resolved). */
	realPath?: string;
	isFile: boolean;
	isExecutable: boolean;
}

export interface ResolveExecutableInput {
	home: string;
	/** Vault root. Anything resolved inside it is refused. */
	vaultPath?: string;
	trustedDirs?: string[];
	/** Probe a candidate absolute path. Injected so this stays testable. */
	probe: (candidate: string) => PathProbe | null;
}

export interface ResolveExecutableResult {
	ok: boolean;
	path?: string;
	reason?: "missing" | "untrusted-location" | "inside-vault" | "not-a-file" | "not-executable";
}

function isInside(parent: string, child: string): boolean {
	const base = parent.replace(/\/+$/, "");
	const full = child.replace(/\/+$/, "");
	return full === base || full.startsWith(`${base}/`);
}

export function resolveCodexExecutable(
	input: ResolveExecutableInput
): ResolveExecutableResult {
	const dirs = input.trustedDirs || trustedCodexDirs(input.home);
	const candidates = dirs.map((dir) => `${dir.replace(/\/+$/, "")}/codex`);
	let sawUntrusted = false;
	let sawNonFile = false;
	let sawNonExec = false;
	for (const candidate of candidates) {
		const probed = input.probe(candidate);
		if (!probed) continue;
		const real = probed.realPath || candidate;
		if (input.vaultPath && (isInside(input.vaultPath, candidate) || isInside(input.vaultPath, real))) {
			return { ok: false, reason: "inside-vault" };
		}
		// Both the link location and its target must sit in a trusted dir.
		const trusted =
			dirs.some((dir) => isInside(dir, candidate)) &&
			dirs.some((dir) => isInside(dir, real));
		if (!trusted) {
			sawUntrusted = true;
			continue;
		}
		if (!probed.isFile) {
			sawNonFile = true;
			continue;
		}
		if (!probed.isExecutable) {
			sawNonExec = true;
			continue;
		}
		return { ok: true, path: candidate };
	}
	if (sawUntrusted) return { ok: false, reason: "untrusted-location" };
	if (sawNonFile) return { ok: false, reason: "not-a-file" };
	if (sawNonExec) return { ok: false, reason: "not-executable" };
	return { ok: false, reason: "missing" };
}

// --- Fixed argv -------------------------------------------------------------
// No user content in argv: the reviewed prompt goes to stdin only. No shell,
// no extra directories, no output-file path, no config from the vault.

export interface CodexArgvInput {
	model: string;
	effort: Effort;
	cwd: string;
}

export function buildCodexArgv(input: CodexArgvInput): string[] {
	if (!isSupportedCodexModel(input.model)) {
		throw new Error(`Unsupported Codex model: ${input.model}`);
	}
	if (!isEffortSupported(input.model, input.effort)) {
		throw new Error(`Unsupported reasoning effort for ${input.model}: ${input.effort}`);
	}
	const argv: string[] = [
		"exec",
		"--json",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		"--sandbox",
		"read-only",
		"--color",
		"never",
		"-C",
		input.cwd,
		"-m",
		input.model,
		// Turn off what this CLI version still lets config/argv control.
		"-c",
		"approval_policy=\"never\"",
		"-c",
		"skills.include_instructions=false",
		"-c",
		"tools.web_search=false",
		"-c",
		"tools.update_plan.enabled=false",
		"-c",
		"tools.experimental_request_user_input.enabled=false",
	];
	if (input.effort !== "auto") {
		argv.push("-c", `model_reasoning_effort="${input.effort}"`);
	}
	// `-` reads the prompt from stdin. Never pass the prompt in argv.
	argv.push("-");
	return argv;
}

// --- Sanitized environment --------------------------------------------------
// Allowlist only. API keys, tokens, proxy and provider overrides in the parent
// environment can never reach the child.

export const CODEX_PATH =
	"/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export interface CodexEnvInput {
	home: string;
	codexHome?: string;
	baseEnv?: Record<string, string | undefined>;
	path?: string;
}

export function buildCodexEnv(input: CodexEnvInput): Record<string, string> {
	const env: Record<string, string> = {
		PATH: input.path || CODEX_PATH,
		HOME: input.home,
		CODEX_HOME: input.codexHome || `${input.home.replace(/\/+$/, "")}/.codex`,
		LANG: "en_US.UTF-8",
		TERM: "dumb",
	};
	const base = input.baseEnv || {};
	for (const key of ["TZ", "USER"]) {
		const value = base[key];
		if (typeof value === "string" && value && !/KEY|TOKEN|SECRET|PASSWORD/i.test(key)) {
			env[key] = value;
		}
	}
	return env;
}

// --- Frozen prompt ----------------------------------------------------------
// The exact string shown in the preview is the exact string written to stdin.

export interface PromptMessage {
	role: string;
	content: string;
}

export function buildCodexPrompt(messages: PromptMessage[]): string {
	const parts = messages.map(
		(message) => `[${message.role}]\n${message.content}`
	);
	return `${parts.join("\n\n")}\n`;
}

// --- Status sanitization ----------------------------------------------------

export function sanitizeCodexStatus(text: string): string {
	return String(text || "")
		.replace(/sk-or-v1-[A-Za-z0-9_-]+/g, "[redacted]")
		.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted]")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 200);
}

export const ZDR_NOTICE =
	"ChatGPT/Codex privacy terms apply: OpenRouter zero-data-retention (ZDR) does not apply to this request.";
export const CODEX_OUTPUT_NOTICE =
	"Output length is managed by Codex; the OpenRouter max-response-tokens setting is not used.";
