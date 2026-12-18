// Desktop-only Node runtime for the Codex adapter. Node builtins are loaded
// lazily through an indirect eval so the bundle still loads on Obsidian mobile
// (where `require` does not exist); every entry point fails closed there and
// the caller checks the platform before calling any of these.

import { CODEX_PATH } from "./policy.ts";
import type { CodexChild, SpawnCodex } from "./runner.ts";
import type { ProbeResult, ProbeRunner } from "./setup.ts";

type NodeRequire = (id: string) => any;

function nodeRequire(id: string): any {
	// Indirect eval keeps the bundler from hoisting a top-level `require` that
	// would break mobile at module-evaluation time.
	const getter = (0, eval)("typeof require === 'function' ? require : undefined") as NodeRequire | undefined;
	if (!getter) throw new Error("Node runtime is unavailable on this platform");
	return getter(id);
}

export function nodePlatform(): string {
	try {
		return String(nodeRequire("node:process").platform || "unknown");
	} catch {
		return "unknown";
	}
}

export function homeDir(): string {
	try {
		return String(nodeRequire("node:os").homedir() || "");
	} catch {
		return "";
	}
}

export function systemTempDir(): string {
	try {
		return String(nodeRequire("node:os").tmpdir() || "/tmp");
	} catch {
		return "/tmp";
	}
}

/** Probe one candidate path for executable resolution. */
export function probeExecutablePath(candidate: string) {
	try {
		const fs = nodeRequire("node:fs");
		const stat = fs.statSync(candidate);
		let isExecutable = false;
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			isExecutable = true;
		} catch {
			isExecutable = false;
		}
		let realPath = candidate;
		try {
			realPath = fs.realpathSync(candidate);
		} catch {
			realPath = candidate;
		}
		return { realPath, isFile: stat.isFile(), isExecutable };
	} catch {
		return null;
	}
}

/** Fresh clean working directory outside the vault, removed after the run. */
export function makeTempCwd(): string {
	const fs = nodeRequire("node:fs");
	const os = nodeRequire("node:os");
	const path = nodeRequire("node:path");
	return String(fs.mkdtempSync(path.join(os.tmpdir(), "augmented-canvas-codex-")));
}

export function removeTempCwd(dir: string): void {
	const fs = nodeRequire("node:fs");
	fs.rmSync(dir, { recursive: true, force: true });
}

/** Real subprocess spawn: fixed argv, no shell, piped stdio. */
export const spawnCodex: SpawnCodex = (binary, argv, options) => {
	const cp = nodeRequire("node:child_process");
	const child = cp.spawn(binary, argv, {
		cwd: options.cwd,
		env: options.env,
		shell: false,
		stdio: options.stdio,
		windowsHide: true,
	});
	return child as unknown as CodexChild;
};

/** Setup probe: only `--version` / `login status`, never a prompt. */
export const probeRunner: ProbeRunner = (input) =>
	new Promise<ProbeResult>((resolve) => {
		let settled = false;
		const done = (value: ProbeResult) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		try {
			const cp = nodeRequire("node:child_process");
			const child = cp.spawn(input.binary, input.argv, {
				cwd: input.cwd,
				env: { ...input.env, PATH: input.env.PATH || CODEX_PATH },
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// gone
				}
				done({ status: null, stdout, stderr });
			}, input.timeoutMs);
			(timer as any)?.unref?.();
			child.stdout?.on("data", (chunk: Buffer | string) => {
				stdout += chunk.toString();
			});
			child.stderr?.on("data", (chunk: Buffer | string) => {
				stderr += chunk.toString();
			});
			child.on("error", () => {
				clearTimeout(timer);
				done({ status: -1, stdout: "", stderr: "" });
			});
			child.on("exit", (code: number | null) => {
				clearTimeout(timer);
				done({ status: code, stdout, stderr });
			});
		} catch {
			done({ status: -1, stdout: "", stderr: "" });
		}
	});
