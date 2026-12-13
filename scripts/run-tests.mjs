#!/usr/bin/env node
// Run one test suite and refuse zero-selection.
//
//   node scripts/run-tests.mjs --min 5 plugins/augmented-canvas-openrouter/tests/control.test.ts
//
// Exits non-zero when the suite fails, when fewer than --min tests executed, or
// when the file does not exist. TAP summary is parsed, so an empty suite is a
// failure instead of a green "no tests".

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";

const args = process.argv.slice(2);
let min = 1;
const files = [];
for (let index = 0; index < args.length; index++) {
	const arg = args[index];
	if (arg === "--min") {
		min = Number.parseInt(args[++index], 10);
		if (!Number.isFinite(min) || min < 1) {
			console.error("run-tests: --min needs a positive integer");
			process.exit(2);
		}
		continue;
	}
	files.push(arg);
}

if (!files.length) {
	console.error("run-tests: no test file given");
	process.exit(2);
}

for (const file of files) {
	if (!existsSync(file)) {
		console.error(`run-tests: test file not found: ${file}`);
		process.exit(1);
	}
}

const start = Date.now();
const child = spawnSync(
	process.execPath,
	["--test", "--test-reporter=tap", ...files],
	{ encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 300000 }
);

const output = `${child.stdout || ""}${child.stderr || ""}`;
process.stdout.write(output);
if (child.error) {
	console.error(`run-tests: could not run ${files.join(", ")}: ${child.error.message}`);
	process.exit(1);
}

const number = (name) => {
	const match = output.match(new RegExp(`^# ${name} (\\d+)$`, "m"));
	return match ? Number.parseInt(match[1], 10) : null;
};

const tests = number("tests");
const failures = number("fail");
const cancelled = number("cancelled");
const skipped = number("skipped");

const problems = [];
if (tests === null) problems.push("no TAP summary in output");
if (tests !== null && tests < min) problems.push(`selected ${tests} tests, need at least ${min}`);
if (failures === null || failures > 0) problems.push(`${failures ?? "unknown"} failing tests`);
if (cancelled === null || cancelled > 0) problems.push(`${cancelled ?? "unknown"} cancelled tests`);
// A skip is only allowed when the remaining executed tests still reach --min:
// a suite that skips everything (or everything but one) still fails.
const executed = tests === null ? 0 : tests - (skipped ?? 0);
if (tests !== null && executed < min) {
	problems.push(`executed ${executed} tests (${skipped ?? 0} skipped), need at least ${min}`);
}

if (problems.length || child.status !== 0) {
	console.error(
		`\nrun-tests: FAIL ${files.join(" ")} (${((Date.now() - start) / 1000).toFixed(1)}s): ${problems.join("; ") || `exit ${child.status}`}`
	);
	process.exit(1);
}

console.log(
	`run-tests: OK ${files.join(" ")}: ${executed} tests passed (min ${min}), ${((Date.now() - start) / 1000).toFixed(1)}s`
);
