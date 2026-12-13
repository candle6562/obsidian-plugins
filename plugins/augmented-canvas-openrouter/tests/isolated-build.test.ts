// C3 (isolated build): the disposable build harness must be pinned, read-only
// against its source, and fail closed when its guarantees are removed.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PLUGIN_DIR } from "./helpers.ts";

function copyPlugin(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "ac-isolated-"));
	cpSync(PLUGIN_DIR, dir, {
		recursive: true,
		dereference: true,
		filter: (src) => {
			const relative = path.relative(PLUGIN_DIR, src);
			return relative !== "node_modules" && relative !== "dist" && !relative.startsWith("node_modules/") && !relative.startsWith("dist/");
		},
	});
	return dir;
}

function runCheck(dir: string): { status: number; stdout: string; stderr: string } {
	const result = spawnSync("bash", [path.join(dir, "scripts", "build-isolated.sh"), "--check"], {
		encoding: "utf8",
	});
	return { status: result.status ?? -1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

function mutate(dir: string, relative: string, from: string | RegExp, to: string): void {
	const file = path.join(dir, relative);
	const before = readFileSync(file, "utf8");
	const after = typeof from === "string" ? before.split(from).join(to) : before.replace(from, to);
	assert.notEqual(after, before, `mutation had no effect on ${relative}`);
	writeFileSync(file, after);
}

function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current)) {
			const full = path.join(current, entry);
			if (statSync(full).isDirectory()) walk(full);
			else out.push(path.relative(dir, full));
		}
	};
	walk(dir);
	return out.sort();
}

test("isolated-build: --check passes for the real plugin", () => {
	const result = runCheck(PLUGIN_DIR);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /harness OK/);
});

test("isolated-build: --check writes nothing into the source tree", () => {
	const before = snapshot(PLUGIN_DIR);
	const result = runCheck(PLUGIN_DIR);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(snapshot(PLUGIN_DIR), before);
});

test("isolated-build: an unpinned Node image fails the check", () => {
	const dir = copyPlugin();
	try {
		mutate(
			dir,
			"Dockerfile",
			/node:22\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}/g,
			"node:latest"
		);
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /unpinned or non-Node image/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolated-build: dropping npm ci --ignore-scripts fails the check", () => {
	const dir = copyPlugin();
	try {
		mutate(dir, "Dockerfile", "RUN npm ci --ignore-scripts", "RUN npm ci");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing: npm ci --ignore-scripts/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolated-build: a stale alternate lockfile fails the check", () => {
	const dir = copyPlugin();
	try {
		writeFileSync(path.join(dir, "yarn.lock"), "# stale\n");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /stale alternate lockfile/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolated-build: a forbidden runtime dependency fails the check", () => {
	const dir = copyPlugin();
	try {
		const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
		pkg.dependencies.openai = "4.0.0";
		writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, "\t"));
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /runtime dependencies must be exactly monkey-around@2\.3\.0/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolated-build: a missing lockfile fails the check", () => {
	const dir = copyPlugin();
	try {
		rmSync(path.join(dir, "package-lock.json"));
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /missing package-lock\.json/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
