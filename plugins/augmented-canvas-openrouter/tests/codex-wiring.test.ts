// C3/C4 wiring: `test-codex` must be selected by `make test`, hosted CI and
// the local merge gate, and removing any one of those selections must fail the
// independent wiring check.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./helpers.ts";

const ENTRY = path.join(REPO_ROOT, "scripts", "check-ci-wiring.mjs");

function runCheck(root: string, extraEnv: Record<string, string> = {}) {
	const result = spawnSync(process.execPath, [ENTRY, "--root", root], {
		encoding: "utf8",
		env: { ...process.env, ...extraEnv },
	});
	return { status: result.status ?? -1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

const COPIED = [
	"Makefile",
	".software-factory.json",
	"scripts/check-ci-wiring.mjs",
	"scripts/run-tests.mjs",
	".github/workflows/ci.yml",
	".github/workflows/release.yml",
	"plugins/augmented-canvas-openrouter/tests",
];

function copySkeleton(): string {
	const dir = mkdtempSync(path.join(tmpdir(), "ac-codex-wiring-"));
	for (const relative of COPIED) {
		const full = path.join(REPO_ROOT, relative);
		assert.ok(existsSync(full), `missing ${relative}`);
		cpSync(full, path.join(dir, relative), { recursive: true });
	}
	// The test-codex target runs two files; make sure the second exists in the copy.
	const codexTests = path.join(dir, "plugins/augmented-canvas-openrouter/tests/codex-wiring.test.ts");
	assert.ok(existsSync(codexTests));
	return dir;
}

function mutate(dir: string, relative: string, from: string | RegExp, to: string): void {
	const file = path.join(dir, relative);
	const before = readFileSync(file, "utf8");
	const after = typeof from === "string" ? before.split(from).join(to) : before.replace(from, to);
	assert.notEqual(after, before, `mutation had no effect on ${relative}`);
	writeFileSync(file, after);
}

test("codex-wiring: the real repo selects test-codex in make test, CI and the merge gate", () => {
	const result = runCheck(REPO_ROOT);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /make test-codex -> plugins\/augmented-canvas-openrouter\/tests\/codex\.test\.ts/);
	const makefile = readFileSync(path.join(REPO_ROOT, "Makefile"), "utf8");
	assert.match(makefile, /^test:[^\n]*\btest-codex\b/m);
	assert.match(makefile, /^test-codex:\n\t\$\(RUN\) --min \d+ .*codex\.test\.ts/m);
});

test("codex-wiring: dropping test-codex from `make test` fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, "Makefile", /^(test:[^\n]*)\s+test-codex$/m, "$1");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Makefile `test` does not select test-codex/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("codex-wiring: a test-codex target that stops running its suite fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(
			dir,
			"Makefile",
			/^test-codex:\n\t\$\(RUN\) --min \d+ \$\(PLUGIN\)\/tests\/codex\.test\.ts.*$/m,
			"test-codex:\n\t@echo codex skipped"
		);
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Makefile target test-codex does not run .*codex\.test\.ts/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("codex-wiring: hosted CI or the merge gate dropping the run fails the check", () => {
	const ciDir = copySkeleton();
	try {
		mutate(ciDir, ".github/workflows/ci.yml", /^\s*run:\s*make test\s*$/m, "run: echo skipped");
		const ciResult = runCheck(ciDir);
		assert.notEqual(ciResult.status, 0);
		assert.match(ciResult.stderr, /CI workflow does not run `make test`/);
	} finally {
		rmSync(ciDir, { recursive: true, force: true });
	}
	const gateDir = copySkeleton();
	try {
		mutate(gateDir, ".software-factory.json", '"plugin-tests"\n      ]', '"none"\n      ]');
		const gateResult = runCheck(gateDir);
		assert.notEqual(gateResult.status, 0);
		assert.match(gateResult.stderr, /flow\.gates\.merge does not select plugin-tests/);
	} finally {
		rmSync(gateDir, { recursive: true, force: true });
	}
});
