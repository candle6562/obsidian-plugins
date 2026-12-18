// C4: independent wiring check — hosted CI, the resolved local merge gate, and
// the release workflow must select every suite; removing any one of those
// selections must fail the check.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readPlugin, readRepo, REPO_ROOT } from "./helpers.ts";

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
	const dir = mkdtempSync(path.join(tmpdir(), "ac-wiring-"));
	for (const relative of COPIED) {
		const full = path.join(REPO_ROOT, relative);
		assert.ok(existsSync(full), `missing ${relative}`);
		cpSync(full, path.join(dir, relative), { recursive: true });
	}
	return dir;
}

function mutate(dir: string, relative: string, from: string | RegExp, to: string): void {
	const file = path.join(dir, relative);
	const before = readFileSync(file, "utf8");
	const after = typeof from === "string" ? before.split(from).join(to) : before.replace(from, to);
	assert.notEqual(after, before, `mutation had no effect on ${relative}`);
	writeFileSync(file, after);
}

test("ci-wiring: the real repo passes, including a named merge gate", () => {
	const result = runCheck(REPO_ROOT);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check-ci-wiring: OK/);
	assert.match(result.stdout, /make test-control/);
	assert.match(result.stdout, /make test-updates/);
	assert.match(result.stdout, /flow\.gates\.merge includes plugin-tests/);
	// Where the factory scripts exist, the resolved machine + project config is checked too.
	if (/resolved flow\./.test(result.stdout)) {
		assert.match(result.stdout, /"plugin-tests"/);
	} else {
		assert.match(result.stdout, /resolved config check skipped/);
	}
});

test("ci-wiring: hosted CI dropping `make test` fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".github/workflows/ci.yml", /^\s*run: make test\s*$/m, "run: echo skipping");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /CI workflow does not run `make test`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: the permissive no-tests fallback coming back fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(
			dir,
			".github/workflows/ci.yml",
			"      - name: Run all plugin suites\n        run: make test",
			'      - name: Run all plugin suites\n        run: |\n          echo "No recognized tests yet."'
		);
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /permissive fallback/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: the Makefile dropping a suite from `test` fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, "Makefile", "test: test-control test-client", "test: test-client");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Makefile `test` does not select test-control/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: a suite target that stops invoking its test file fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(
			dir,
			"Makefile",
			"$(RUN) --min 8 $(PLUGIN)/tests/control.test.ts",
			"@echo control skipped"
		);
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /does not run .*control\.test\.ts/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: flow.checks.plugin-tests no longer running `make test` fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".software-factory.json", '"run": "make test"', '"run": "make lint"');
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /plugin-tests\.run is "make lint"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: flow.gates.merge dropping plugin-tests fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".software-factory.json", '"plugin-tests"\n      ]', '"something-else"\n      ]');
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /flow\.gates\.merge does not select plugin-tests/);
		assert.match(result.stderr, /assigns undefined check/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: a resolved local config that loses plugin-tests fails the check", (t) => {
	const dir = copySkeleton();
	const resolvedAvailable = /resolved flow\./.test(runCheck(dir).stdout);
	if (!resolvedAvailable) {
		rmSync(dir, { recursive: true, force: true });
		t.skip("factory config resolver (sf_config.py) not installed on this machine");
		return;
	}
	const config = path.join(mkdtempSync(path.join(tmpdir(), "ac-wiring-env-")), "config.json");
	try {
		writeFileSync(config, JSON.stringify({ flow: { gates: { merge: [] } } }));
		const result = runCheck(dir, { SOFTWARE_FACTORY_CONFIG: config });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /resolved config lost plugin-tests from flow\.gates\.merge/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(path.dirname(config), { recursive: true, force: true });
	}
});

test("ci-wiring: the release workflow dropping an install file fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".github/workflows/release.yml", '"$RUNNER_TEMP/artifacts/SHA256SUMS" \\\n', "");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /release workflow does not attach SHA256SUMS/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: the Makefile dropping test-updates from `test` fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, "Makefile", " test-updates", "");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Makefile `test` does not select test-updates/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: removing the protected release-signing job fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".github/workflows/release.yml", "    environment: release-signing\n", "");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /no signing job with `environment: release-signing`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: leaking RELEASE_SIGNING_KEY into the build job fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(
			dir,
			".github/workflows/release.yml",
			"      - name: Run all plugin suites\n",
			"      - name: Run all plugin suites\n        env:\n          RELEASE_SIGNING_KEY: leaked\n"
		);
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /RELEASE_SIGNING_KEY must not be referenced outside the signing job/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: dropping the SHA256SUMS.sig upload fails the check", () => {
	const dir = copySkeleton();
	try {
		mutate(dir, ".github/workflows/release.yml", "signed/SHA256SUMS.sig", "signed/ignored.bin");
		const result = runCheck(dir);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /signing job does not produce\/attach SHA256SUMS\.sig/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-wiring: CI is wired the way the repo claims", () => {
	const ci = readRepo(".github/workflows/ci.yml");
	assert.match(ci, /^\s*run:\s*make test\s*$/m);
	assert.match(ci, /node-version: "22\.20\.0"/);
	const release = readRepo(".github/workflows/release.yml");
	assert.match(release, /tags:/);
	assert.match(release, /make test/);
	const makefile = readRepo("Makefile");
	for (const suite of [
		"test-control",
		"test-client",
		"test-privacy",
		"test-supply-chain",
		"test-isolated-build",
		"test-ci-wiring",
		"test-updates",
		"test-socratic",
		"test-importer",
		"test-critic-and-cards",
	]) {
		assert.ok(makefile.includes(suite), `Makefile missing ${suite}`);
	}
	assert.match(pluginReadme(), /build-isolated/);
	assert.match(pluginReadme(), /Check for updates/);
	assert.match(pluginReadme(), /Sync/);
	assert.match(pluginReadme(), /RELEASE_SIGNING_KEY/);
	assert.match(release, /environment: release-signing/);
	assert.match(ci, /^((?!RELEASE_SIGNING_KEY).)*$/s, "CI must never reference the signing key");
});

function pluginReadme(): string {
	return readPlugin("README.md");
}
