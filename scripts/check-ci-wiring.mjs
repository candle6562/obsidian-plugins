#!/usr/bin/env node
// Independent wiring check for C4.
//
//   node scripts/check-ci-wiring.mjs [--root DIR] [--no-resolved]
//
// Fails (exit 1) when:
//   - hosted CI stops invoking `make test`, or the permissive no-tests fallback
//     comes back,
//   - the release workflow stops running tests or stops attaching the four
//     install files,
//   - the Makefile stops selecting (or stops invoking) any added test suite,
//   - the project config stops defining flow.checks.plugin-tests as `make test`,
//   - the project config stops assigning plugin-tests to flow.gates.merge,
//   - the *resolved* local config (machine + project) loses plugin-tests, when
//     the factory scripts are available on this machine.
//
// It asserts what runs, not that the files merely mention the names.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
let root = path.dirname(HERE);
let checkResolved = true;
for (let index = 0; index < args.length; index++) {
	if (args[index] === "--root") root = path.resolve(args[++index]);
	else if (args[index] === "--no-resolved") checkResolved = false;
	else {
		console.error(`check-ci-wiring: unknown argument: ${args[index]}`);
		process.exit(2);
	}
}

const SUITES = [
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
];
const SUITE_FILES = {
	"test-control": "plugins/augmented-canvas-openrouter/tests/control.test.ts",
	"test-client": "plugins/augmented-canvas-openrouter/tests/client.test.ts",
	"test-privacy": "plugins/augmented-canvas-openrouter/tests/privacy.test.ts",
	"test-supply-chain": "plugins/augmented-canvas-openrouter/tests/supply-chain.test.ts",
	"test-isolated-build": "plugins/augmented-canvas-openrouter/tests/isolated-build.test.ts",
	"test-ci-wiring": "plugins/augmented-canvas-openrouter/tests/ci-wiring.test.ts",
	"test-updates": "plugins/augmented-canvas-openrouter/tests/updates.test.ts",
	"test-socratic": "plugins/augmented-canvas-openrouter/tests/socratic.test.ts",
	"test-importer": "plugins/augmented-canvas-openrouter/tests/importer.test.ts",
	"test-critic-and-cards": "plugins/augmented-canvas-openrouter/tests/critic-and-cards.test.ts",
};
const INSTALL_FILES = ["main.js", "manifest.json", "styles.css", "SHA256SUMS"];

const errors = [];
const notes = [];
const fail = (message) => errors.push(message);

function read(relative) {
	const full = path.join(root, relative);
	if (!existsSync(full)) {
		fail(`missing file: ${relative}`);
		return "";
	}
	return readFileSync(full, "utf8");
}

// --- Makefile: `make test` must select and invoke every suite ---------------
const makefile = read("Makefile");
if (makefile) {
	if (!/^RUN\s*:=\s*node scripts\/run-tests\.mjs\s*$/m.test(makefile)) {
		fail("Makefile RUN is not `node scripts/run-tests.mjs`");
	}
	if (!/^PLUGIN\s*:=\s*plugins\/augmented-canvas-openrouter\s*$/m.test(makefile)) {
		fail("Makefile PLUGIN is not the plugin directory");
	}
	const testLine = makefile.match(/^test:[^\n]*(?:\n\s+\S[^\n]*)*/m)?.[0] || "";
	const dependencies = testLine
		.replace(/^test:/, "")
		.split(/[\s\\]+/)
		.filter(Boolean);
	for (const suite of SUITES) {
		if (!dependencies.includes(suite)) {
			fail(`Makefile \`test\` does not select ${suite}`);
		}
		const target = makefile.match(new RegExp(`^${suite}:[^\\n]*\\n(?:\\t[^\\n]*\\n?)*`, "m"))?.[0] || "";
		const file = SUITE_FILES[suite];
		if (!target) {
			fail(`Makefile has no ${suite} target`);
			continue;
		}
		if (!target.includes("$(RUN)") || !target.includes(`/tests/${path.basename(file)}`)) {
			fail(`Makefile target ${suite} does not run ${file} through $(RUN)`);
		}
		if (!/--min\s+\d+/.test(target)) {
			fail(`Makefile target ${suite} does not declare --min (zero-test failure)`);
		}
	}
	if (/\|\|\s*true/.test(makefile)) fail("Makefile swallows failures with `|| true`");
}

// --- Hosted CI: explicit `make test`, no permissive fallback ---------------
const ci = read(".github/workflows/ci.yml");
if (ci) {
	if (!/^\s*run:\s*make test\s*$/m.test(ci)) {
		fail("CI workflow does not run `make test` as its own command");
	}
	for (const fallback of [
		"No recognized tests yet",
		"-f Makefile ]",
		"npm test",
		"unittest discover",
	]) {
		if (ci.includes(fallback)) fail(`CI workflow still has a permissive fallback: ${fallback}`);
	}
	if (!/setup-node/.test(ci) || !/node-version:\s*['"]?22\./.test(ci)) {
		fail("CI workflow does not pin Node 22 with actions/setup-node");
	}
}

// --- Release workflow: tests then the four install artifacts ---------------
const release = read(".github/workflows/release.yml");
if (release) {
	if (!/^\s*run:\s*make test\s*$/m.test(release)) {
		fail("release workflow does not run `make test` before building");
	}
	if (!/^on:\s*\n\s+push:\s*\n\s+tags:/m.test(release)) {
		fail("release workflow is not tag-triggered");
	}
	if (!/gh release upload/.test(release)) {
		fail("release workflow does not upload release assets");
	}
	for (const file of INSTALL_FILES) {
		if (!release.includes(`$RUNNER_TEMP/artifacts/${file}`)) {
			fail(`release workflow does not attach ${file}`);
		}
	}
	if (!/permissions:\s*\n\s+contents:\s*write/.test(release)) {
		fail("release workflow does not declare least-privilege contents: write");
	}

	// Signing: SHA256SUMS signed with Ed25519 only in a separate protected job
	// after tests, isolated from builds and pull requests.
	const jobs = splitJobs(release);
	const signJob = jobs.find((job) => /^\s+environment:\s*(?:\n\s+name:\s*)?release-signing\s*$/m.test(job));
	if (!signJob) {
		fail("release workflow has no signing job with `environment: release-signing`");
	} else {
		if (/npm (ci|install)|build-isolated\.sh|make test|make build/.test(signJob)) {
			fail("signing job must be isolated from tests, dependency installation and builds");
		}
		if (!/SHA256SUMS\.sig/.test(signJob) || !/gh release upload[^\n]*SHA256SUMS\.sig/.test(signJob)) {
			fail("signing job does not produce/attach SHA256SUMS.sig");
		}
		if (!/RELEASE_SIGNING_KEY/.test(signJob)) {
			fail("signing job does not use RELEASE_SIGNING_KEY");
		}
		if (!/needs:/.test(signJob)) {
			fail("signing job must run after the build job");
		}
	}
	// The private key secret must never reach the build job or CI.
	const buildJobs = jobs.filter((job) => job !== signJob);
	for (const job of buildJobs) {
		if (/RELEASE_SIGNING_KEY/.test(job)) {
			fail("RELEASE_SIGNING_KEY must not be referenced outside the signing job");
		}
	}
}

function splitJobs(workflow) {
	const jobsIndex = workflow.search(/^jobs:\s*$/m);
	if (jobsIndex < 0) return [];
	const body = workflow.slice(jobsIndex + "jobs:".length);
	const starts = [...body.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)];
	return starts.map((match, index) =>
		body.slice(match.index, index + 1 < starts.length ? starts[index + 1].index : undefined)
	);
}

// --- Project flow config: named check + merge gate assignment --------------
const project = read(".software-factory.json");
let projectConfig = null;
if (project) {
	try {
		projectConfig = JSON.parse(project);
	} catch (error) {
		fail(`.software-factory.json is not valid JSON: ${error.message}`);
	}
}
if (projectConfig) {
	const checks = projectConfig?.flow?.checks || {};
	const pluginTests = checks["plugin-tests"];
	if (!pluginTests || typeof pluginTests.run !== "string") {
		fail("flow.checks.plugin-tests is not defined");
	} else if (pluginTests.run.trim() !== "make test") {
		fail(`flow.checks.plugin-tests.run is "${pluginTests.run}", expected "make test"`);
	}
	const gates = projectConfig?.flow?.gates || {};
	const merge = Array.isArray(gates.merge) ? gates.merge : [];
	if (!merge.includes("plugin-tests")) {
		fail("flow.gates.merge does not select plugin-tests");
	}
	for (const name of merge) {
		if (typeof name !== "string" || !checks[name]) {
			fail(`flow.gates.merge assigns undefined check: ${JSON.stringify(name)}`);
		}
	}
	if (merge.some((name) => name === "plugin-tests") && !gates.merge.includes("plugin-tests")) {
		fail("flow.gates.merge handling is inconsistent");
	}
}

// --- Resolved local configuration (machine + project), when available ------
function configScript() {
	const candidates = [
		process.env.SF_CONFIG_SCRIPT,
		path.join(homedir(), ".agents", "skills", "software-factory", "scripts", "sf_config.py"),
		path.join(homedir(), ".software-factory", "install-source", "software-factory", "scripts", "sf_config.py"),
	].filter(Boolean);
	return candidates.find((candidate) => existsSync(candidate)) || null;
}

let resolvedText = "";
if (checkResolved && projectConfig) {
	const script = configScript();
	if (!script) {
		notes.push("resolved config check skipped: sf_config.py not found on this machine");
	} else {
		const run = (key) =>
			execFileSync("python3", [script, "get", key], {
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		try {
			const resolvedChecks = JSON.parse(run("flow.checks") || "{}");
			const resolvedMerge = JSON.parse(run("flow.gates.merge") || "[]");
			resolvedText = `resolved flow.checks=${Object.keys(resolvedChecks).join(",") || "{}"} flow.gates.merge=${JSON.stringify(resolvedMerge)}`;
			if (!resolvedChecks["plugin-tests"]) {
				fail("resolved config lost flow.checks.plugin-tests");
			} else if (resolvedChecks["plugin-tests"].run !== "make test") {
				fail(`resolved flow.checks.plugin-tests.run is ${JSON.stringify(resolvedChecks["plugin-tests"].run)}`);
			}
			if (!Array.isArray(resolvedMerge) || !resolvedMerge.includes("plugin-tests")) {
				fail("resolved config lost plugin-tests from flow.gates.merge");
			}
			for (const name of resolvedMerge || []) {
				if (!resolvedChecks[name]) {
					fail(`resolved flow.gates.merge assigns undefined check: ${name}`);
				}
			}
			notes.push(resolvedText);
		} catch (error) {
			fail(`could not resolve the local flow config: ${error.message}`);
		}
	}
}

// --- Suite files exist so a selected target cannot run zero tests ----------
for (const [suite, file] of Object.entries(SUITE_FILES)) {
	const full = path.join(root, file);
	if (!existsSync(full)) fail(`${suite} selects a missing test file: ${file}`);
	else if (!/^test\(/m.test(readFileSync(full, "utf8"))) {
		fail(`${file} declares no tests`);
	}
}

if (errors.length) {
	console.error(`check-ci-wiring: FAILED (${errors.length})`);
	for (const error of errors) console.error(` - ${error}`);
	process.exit(1);
}

console.log("check-ci-wiring: OK");
for (const suite of SUITES) console.log(` - make ${suite} -> ${SUITE_FILES[suite]}`);
console.log(" - CI: make test (Node 22 pinned, no fallback)");
console.log(" - release: make test, attaches main.js manifest.json styles.css SHA256SUMS");
console.log(" - flow.checks.plugin-tests = make test; flow.gates.merge includes plugin-tests");
for (const note of notes) console.log(` - ${note}`);
