// One-shot, isolated Codex subprocess runner.
//
// Guarantees:
//   - refuses to launch (fail closed) unless the CLI version has demonstrated
//     tool isolation in the policy;
//   - fixed argv, no shell, sanitized environment, clean temporary cwd;
//   - the reviewed prompt is written to stdin and nowhere else;
//   - accepts final answer events only: any tool/command/web event aborts the
//     run and discards output;
//   - output byte cap, timeout, cancellation and unload kill the child and
//     discard incomplete output;
//   - every failure is a sanitized status, never raw CLI errors.

import {
	DEFAULT_ISOLATION_POLICY,
	buildCodexArgv,
	isEffortSupported,
	isIsolationVerified,
	isSupportedCodexModel,
	sanitizeCodexStatus,
	type Effort,
	type IsolationPolicy,
} from "./policy.ts";

export interface CodexChildStdin {
	write(chunk: string): unknown;
	end(): unknown;
}

export interface CodexChild {
	stdin: CodexChildStdin;
	stdout?: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
	stderr?: { on(event: "data", cb: (chunk: Buffer | string) => void): unknown } | null;
	on(event: "exit", cb: (code: number | null, signal: string | null) => void): unknown;
	on(event: "error", cb: (error: Error) => void): unknown;
	kill(signal?: string): unknown;
}

export type SpawnCodex = (
	binary: string,
	argv: string[],
	options: { cwd: string; env: Record<string, string>; shell: false; stdio: ["pipe", "pipe", "pipe"] }
) => CodexChild;

export interface RunCodexInput {
	binary: string;
	prompt: string;
	model: string;
	effort: Effort;
	cwd: string;
	env: Record<string, string>;
	spawn: SpawnCodex;
	/** CLI version the policy is checked against; must be isolation-verified. */
	cliVersion: string | null;
	policy?: IsolationPolicy;
	timeoutMs?: number;
	maxOutputBytes?: number;
	signal?: AbortSignal;
	/** Called once when the child is spawned, for cleanup/tests. */
	onSpawn?: (child: CodexChild) => void;
}

export type CodexRunStatus =
	| "ok"
	| "blocked"
	| "cancelled"
	| "timeout"
	| "quota"
	| "malformed"
	| "tool-denied"
	| "output-limit"
	| "failed"
	| "unloaded";

export interface CodexRunResult {
	status: CodexRunStatus;
	/** Final answer text, only when status === "ok". */
	text?: string;
	/** Sanitized status line, safe for a Notice. */
	message: string;
	/** True when output was discarded because of an abort/error. */
	discarded: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;
const KILL_GRACE_MS = 2_000;

const TOOL_ITEM_TYPES = new Set([
	"command_execution",
	"exec_command",
	"mcp_tool_call",
	"file_change",
	"web_search",
	"web_search_call",
	"function_call",
	"custom_tool_call",
	"local_shell_call",
	"tool_call",
]);
const TOOL_EVENT_TYPES = new Set([
	"item.started",
	"exec_command_begin",
	"tool_call",
	"function_call",
	"mcp_tool_call_begin",
	"web_search_begin",
]);

const QUOTA_RE = /usage limit|quota|insufficient_quota|rate[\s_-]*limit|\b429\b|too many requests/i;

function classifyQuota(text: string): boolean {
	return QUOTA_RE.test(text || "");
}

interface ParsedEvent {
	type?: string;
	text?: string;
	message?: string;
	error?: unknown;
	item?: { type?: string; item_type?: string; text?: string; channel?: string; role?: string };
}

function eventType(event: ParsedEvent): string {
	return typeof event.type === "string" ? event.type : "";
}

function itemType(event: ParsedEvent): string {
	const item = event.item;
	if (!item || typeof item !== "object") return "";
	return String(item.item_type || item.type || "");
}

/** True when an event tries to use a tool, command, browser or subagent (unsafe). */
export function isToolEvent(event: ParsedEvent): boolean {
	const type = eventType(event);
	const item = itemType(event);
	if (item && TOOL_ITEM_TYPES.has(item)) return true;
	if (type && TOOL_EVENT_TYPES.has(type) && !(type === "item.started" && !item)) return true;
	// A tool call anywhere in a completed item is a violation even if a text
	// answer follows: the model was able to attempt something it must not.
	const raw = JSON.stringify(event);
	return (
		/"type"\s*:\s*"(command_execution|function_call|custom_tool_call|mcp_tool_call|local_shell_call|web_search_call)"/.test(raw) ||
		/"name"\s*:\s*"(exec_command|shell|spawn_agent|web_search|browser_use)"/.test(raw)
	);
}

function extractAnswerText(event: ParsedEvent): string | null {
	const item = event.item;
	if (!item || typeof item !== "object") return null;
	const itemKind = itemType(event);
	if (itemKind !== "agent_message" && itemKind !== "message") return null;
	// Commentary / reasoning is not the final answer.
	if (item.channel && item.channel !== "final" && item.channel !== "answer") return null;
	const text = typeof item.text === "string" ? item.text : "";
	return text || null;
}

/**
 * Run one Codex question. Resolves only after the child is gone and output is
 * either accepted (status ok) or discarded.
 */
export function runCodexOnce(input: RunCodexInput): Promise<CodexRunResult> {
	const policy = input.policy || DEFAULT_ISOLATION_POLICY;
	if (!isIsolationVerified(input.cliVersion, policy)) {
		return Promise.resolve({
			status: "blocked",
			message: `Blocked: no demonstrated tool isolation for Codex CLI ${input.cliVersion || "unknown"}. Nothing was launched.`,
			discarded: true,
		});
	}
	if (!isSupportedCodexModel(input.model)) {
		return Promise.resolve({
			status: "blocked",
			message: `Blocked: unsupported Codex model ${input.model}. Nothing was launched.`,
			discarded: true,
		});
	}
	if (!isEffortSupported(input.model, input.effort)) {
		return Promise.resolve({
			status: "blocked",
			message: `Blocked: unsupported effort ${input.effort} for ${input.model}. Nothing was launched.`,
			discarded: true,
		});
	}
	if (input.signal?.aborted) {
		return Promise.resolve({
			status: "cancelled",
			message: "Cancelled before launch. Nothing was sent.",
			discarded: true,
		});
	}

	let argv: string[];
	try {
		argv = buildCodexArgv({ model: input.model, effort: input.effort, cwd: input.cwd });
	} catch (error) {
		return Promise.resolve({
			status: "blocked",
			message: sanitizeCodexStatus(error instanceof Error ? error.message : String(error)),
			discarded: true,
		});
	}

	return new Promise<CodexRunResult>((resolve) => {
		let settled = false;
		let child: CodexChild | undefined;
		let buffer = "";
		let outputBytes = 0;
		let finalAnswer: string | null = null;
		let sawTurnCompleted = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const cleanupTmp = () => {
			if (timer) clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			timer = undefined;
			killTimer = undefined;
			input.signal?.removeEventListener("abort", onAbort);
		};

		const terminate = () => {
			if (!child) return;
			try {
				child.kill("SIGTERM");
			} catch {
				// already gone
			}
			killTimer = setTimeout(() => {
				try {
					child?.kill("SIGKILL");
				} catch {
					// already gone
				}
			}, KILL_GRACE_MS);
			(killTimer as any)?.unref?.();
		};

		const finish = (result: CodexRunResult) => {
			if (settled) return;
			settled = true;
			cleanupTmp();
			resolve(result);
		};

		const abortWith = (status: CodexRunStatus, message: string) => {
			finalAnswer = null;
			sawTurnCompleted = false;
			terminate();
			finish({ status, message, discarded: true });
		};

		const onAbort = () => abortWith("cancelled", "Run cancelled. Incomplete output discarded.");

		const processLine = (line: string) => {
			if (settled) return;
			const trimmed = line.trim();
			if (!trimmed) return;
			let event: ParsedEvent;
			try {
				event = JSON.parse(trimmed) as ParsedEvent;
			} catch {
				abortWith("malformed", "Malformed event stream from Codex. Output discarded.");
				return;
			}
			if (!event || typeof event !== "object") {
				abortWith("malformed", "Malformed event stream from Codex. Output discarded.");
				return;
			}
			if (isToolEvent(event)) {
				abortWith(
					"tool-denied",
					"Codex tried to use a tool or command; the run was stopped and nothing was inserted."
				);
				return;
			}
			const type = eventType(event);
			if (type === "error" || type === "turn.failed" || type === "turn.aborted") {
				const raw = `${(event as any).message || ""} ${JSON.stringify((event as any).error || "")}`;
				if (classifyQuota(raw)) {
					abortWith("quota", "Codex usage or quota limit reached. Nothing was inserted or retried.");
				} else if (type === "turn.aborted") {
					abortWith("cancelled", "Codex run was aborted. Incomplete output discarded.");
				} else {
					abortWith("failed", "Codex run failed. Nothing was inserted or retried.");
				}
				return;
			}
			const answer = extractAnswerText(event);
			if (answer !== null) finalAnswer = answer;
			if (type === "turn.completed") sawTurnCompleted = true;
		};

		const onData = (chunk: Buffer | string) => {
			if (settled) return;
			const text = chunk.toString();
			outputBytes += Buffer.byteLength(text, "utf8");
			if (outputBytes > (input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)) {
				abortWith("output-limit", "Codex output exceeded the size limit. Output discarded.");
				return;
			}
			buffer += text;
			let newline = buffer.indexOf("\n");
			while (newline !== -1 && !settled) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				processLine(line);
				newline = buffer.indexOf("\n");
			}
		};

		const onExit = (code: number | null) => {
			if (settled) return;
			if (buffer.trim()) {
				processLine(buffer);
				buffer = "";
			}
			if (settled) return;
			if (!sawTurnCompleted) {
				finish({
					status: "malformed",
					message: `Codex exited before returning a final answer${code === null ? "" : ` (exit ${code})`}. Output discarded.`,
					discarded: true,
				});
				return;
			}
			const text = (finalAnswer || "").trim();
			if (!text) {
				finish({
					status: "malformed",
					message: "Codex returned no final answer. Nothing was inserted.",
					discarded: true,
				});
				return;
			}
			finish({ status: "ok", text, message: "Codex answered.", discarded: false });
		};

		try {
			child = input.spawn(input.binary, argv, {
				cwd: input.cwd,
				env: input.env,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch {
			finish({ status: "failed", message: "Codex could not be started. Nothing was sent.", discarded: true });
			return;
		}
		input.onSpawn?.(child);

		child.stdout?.on("data", onData);
		// stderr is ignored on purpose: raw CLI errors may contain account or
		// environment details and must never reach a Notice or a log.
		child.stderr?.on("data", () => {});
		child.on("error", () => {
			abortWith("failed", "Codex could not be started. Nothing was sent.");
		});
		child.on("exit", onExit);

		timer = setTimeout(() => {
			abortWith("timeout", "Codex timed out. Incomplete output discarded.");
		}, input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		(timer as any)?.unref?.();

		input.signal?.addEventListener("abort", onAbort, { once: true });
		if (input.signal?.aborted) {
			onAbort();
			return;
		}

		try {
			// The reviewed prompt goes to stdin only: exact string, nothing else.
			child.stdin.write(input.prompt);
			child.stdin.end();
		} catch {
			abortWith("failed", "Codex could not receive the prompt. Nothing was sent.");
		}
	});
}

/** Cancel an active run (used by plugin unload). */
export function cancelRun(controller: AbortController): void {
	try {
		controller.abort();
	} catch {
		// already aborted
	}
}
