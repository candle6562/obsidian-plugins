// C3: runtime dependency and supply-chain contract.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
	PLUGIN_DIR,
	existsPlugin,
	pluginJson,
	readPlugin,
} from "./helpers.ts";

const FORBIDDEN = ["openai", "js-tiktoken", "fuse.js", "obsidian"];
const LOCK_PATH = path.join(PLUGIN_DIR, "package-lock.json");

test("C3: runtime dependencies are exactly monkey-around 2.3.0", () => {
	const pkg = pluginJson("package.json");
	assert.deepEqual(pkg.dependencies, { "monkey-around": "2.3.0" });

	for (const name of FORBIDDEN) {
		assert.equal(pkg.dependencies[name], undefined, `${name} must not be a runtime dependency`);
	}
	// Obsidian is a build-time type/dev dependency only, never bundled.
	assert.equal(pkg.devDependencies.obsidian, "1.8.7");
	assert.equal(pkg.scripts.build.includes("esbuild"), true);
});

test("C3: every declared dependency is exact-pinned (no ranges)", () => {
	const pkg = pluginJson("package.json");
	for (const [name, version] of Object.entries({
		...pkg.dependencies,
		...pkg.devDependencies,
	})) {
		assert.match(String(version), /^\d+\.\d+\.\d+$/, `${name} is not exact-pinned: ${version}`);
	}
});

test("C3: exactly one lockfile, and no forbidden package in it", () => {
	assert.ok(existsSync(LOCK_PATH));
	for (const stale of ["yarn.lock", "pnpm-lock.yaml", "npm-shrinkwrap.json", "yarn-error.log"]) {
		assert.equal(existsPlugin(stale), false, `stale lockfile present: ${stale}`);
	}
	const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
	assert.equal(lock.lockfileVersion, 3);
	const packages = Object.keys(lock.packages || {});
	for (const forbidden of FORBIDDEN.filter((name) => name !== "obsidian")) {
		assert.equal(
			packages.some((entry) => entry === `node_modules/${forbidden}`),
			false,
			`${forbidden} appears in the lockfile`
		);
	}
	assert.equal(lock.packages["node_modules/monkey-around"].version, "2.3.0");
	assert.equal(lock.packages["node_modules/obsidian"].dev, true);
});

test("C3: source imports no removed runtime dependency", () => {
	const sources = [
		"src/AugmentedCanvasPlugin.ts",
		"src/settings/SettingsTab.ts",
		"src/settings/defaults.ts",
		"src/settings/AugmentedCanvasSettings.ts",
		"src/llm/openrouterClient.ts",
		"src/llm/pluginApi.ts",
		"src/llm/context.ts",
		"src/llm/models.ts",
		"src/privacy/preview.ts",
		"src/privacy/guards.ts",
		"src/privacy/redact.ts",
		"src/search/nativeSearch.ts",
		"src/modals/SystemPromptsModal.ts",
		"src/actions/canvasNodeMenuActions/noteGenerator.ts",
		"src/actions/commands/runPromptFolder.ts",
		"src/actions/commands/relevantQuestions.ts",
	].map(readPlugin);
	const imports = sources
		.join("\n")
		.split("\n")
		.filter((line) => /^\s*(import|export .* from|require\()/.test(line));
	for (const forbidden of FORBIDDEN.filter((name) => name !== "obsidian")) {
		assert.equal(
			imports.some((line) => new RegExp(`["'\`]${forbidden.replace(".", "\\.")}["'\`]`).test(line)),
			false,
			`source imports ${forbidden}`
		);
	}
	const nonObsidianSources = sources.filter((source) => !source.includes('from "obsidian"'));
	assert.ok(nonObsidianSources.length > 0);
});

test("C3: Obsidian stays external in the bundle configuration", () => {
	const config = readPlugin("esbuild.config.mjs");
	assert.match(config, /\n\s*"obsidian",/);
	assert.match(config, /format: "cjs"/);
	assert.match(config, /bundle: true/);
	assert.match(config, /external/);
});

test("C3: the built bundle carries no forbidden runtime, and no inline Obsidian", (t) => {
	const bundle = path.join(PLUGIN_DIR, "dist", "augmented-canvas-openrouter", "main.js");
	if (!existsSync(bundle)) {
		t.diagnostic("no local dist bundle; bundle contents are checked after scripts/build-isolated.sh");
		const pkg = pluginJson("package.json");
		assert.equal(pkg.dependencies.obsidian, undefined);
		return;
	}
	const code = readFileSync(bundle, "utf8");
	for (const forbidden of ["js-tiktoken", "fuse.js"]) {
		assert.equal(code.includes(forbidden), false, `bundle contains ${forbidden}`);
	}
	assert.match(code, /require\("obsidian"\)/);
	assert.equal(code.includes("api.openai.com"), false);
});

test("C3: the Dockerfile builds in a pinned image with the required steps", () => {
	const dockerfile = readPlugin("Dockerfile");
	// Instruction text only: comments may describe what is intentionally absent.
	const instructions = dockerfile
		.split("\n")
		.filter((line) => !line.trim().startsWith("#"))
		.join("\n")
		.replace(/\s+#.*$/gm, "");
	const fromLines = instructions.split("\n").filter((line) => line.startsWith("FROM "));
	assert.ok(fromLines.length >= 1);
	for (const line of fromLines) {
		assert.match(
			line,
			/node:22\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}/,
			`unpinned image: ${line}`
		);
	}
	assert.match(instructions, /npm ci --ignore-scripts/);
	assert.match(instructions, /npm audit --omit=dev/);
	assert.match(instructions, /npm ls --all/);
	assert.match(instructions, /npm run build/);
	assert.match(instructions, /sha256sum main\.js manifest\.json styles\.css > SHA256SUMS/);
	assert.doesNotMatch(instructions, /npm install/);
});

test("C3: the isolated build harness uses a read-only source context and output-only writes", () => {
	const script = readPlugin("scripts/build-isolated.sh");
	// The source tree is a docker build context (read-only), never a writable mount.
	assert.doesNotMatch(script, /-v\s+"?\$?\{?PLUGIN_DIR\}?:/, "source must not be mounted read-write");
	assert.match(script, /docker build --no-cache/);
	assert.match(script, /docker cp "\$container:\/out\/\."/);
	assert.match(script, /--out DIR is required/);
	assert.match(script, /sha256sum -c SHA256SUMS/);
	assert.match(script, /--check/);
});

test("C3: README documents the exact install artifacts and hash check", () => {
	const readme = readPlugin("README.md");
	for (const file of ["main.js", "manifest.json", "styles.css", "SHA256SUMS"]) {
		assert.ok(readme.includes(file), `README does not mention ${file}`);
	}
	assert.match(readme, /sha256sum -c SHA256SUMS/);
	assert.match(readme, /\.obsidian\/plugins\/augmented-canvas-openrouter/);
});

test("C3: two isolated builds are byte-identical when artifact dirs are provided", (t) => {
	const first = process.env.SF_BUILD_A;
	const second = process.env.SF_BUILD_B;
	if (!first || !second) {
		t.diagnostic("SF_BUILD_A/SF_BUILD_B not set; reproducibility is recorded in evidence/isolated-build");
		return;
	}
	const sums = (dir: string) =>
		["main.js", "manifest.json", "styles.css"].map((file) => {
			const data = readFileSync(path.join(dir, file));
			return `${file}:${data.length}:${readFileSync(path.join(dir, "SHA256SUMS"), "utf8").includes(file)}`;
		});
	assert.deepEqual(sums(first), sums(second));
	for (const file of ["main.js", "manifest.json", "styles.css"]) {
		assert.deepEqual(
			readFileSync(path.join(first, file)),
			readFileSync(path.join(second, file)),
			`${file} differs between isolated builds`
		);
	}
	assert.equal(
		readFileSync(path.join(first, "SHA256SUMS"), "utf8"),
		readFileSync(path.join(second, "SHA256SUMS"), "utf8")
	);
});
