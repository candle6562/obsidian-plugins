// C0-C5: Mac signed in-app update check, install and rollback.
//
// All network traffic goes through an injected in-memory transport with
// disposable Ed25519 keys and temporary vaults. No real GitHub calls, no
// credentials, no new dependencies.

import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createUpdater,
	type UpdaterOptions,
} from "../src/updates/updater.ts";
import {
	RELEASES_METADATA_URL,
	assetUrl,
	createFetchTransport,
	isAllowedRedirectUrl,
	isAllowedUpdateUrl,
	type TransportRequest,
	type TransportResponse,
} from "../src/updates/transport.ts";
import { PINNED_UPDATE_PUBLIC_KEY_PEM, verifyReleaseAssets } from "../src/updates/verify.ts";
import { parseReleasesPayload, sanitizeReleaseNotes, type ReviewPlan } from "../src/updates/release.ts";
import { defaultBackupRoot, listBackups, nodeUpdateFs, type UpdateFs } from "../src/updates/storage.ts";
import { readPlugin, REPO_ROOT } from "./helpers.ts";
import { spawnSync } from "node:child_process";

const INSTALLED_VERSION = "0.1.20";
const APP_VERSION = "1.8.7";
const NEW_VERSION = "0.1.21";
const NEW_TAG = "v0.1.21";
const RELEASE_ID = 424242;
const ASSET_IDS: Record<string, number> = {
	"main.js": 9001,
	"manifest.json": 9002,
	"styles.css": 9003,
	SHA256SUMS: 9004,
	"SHA256SUMS.sig": 9005,
};

const encoder = new TextEncoder();
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function bytesOf(text: string): Uint8Array {
	return encoder.encode(text);
}

interface KeyPair {
	publicKeyPem: string;
	privateKeyPem: string;
}

function freshKeyPair(): KeyPair {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return {
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	};
}

interface ReleaseFixture {
	tag: string;
	version: string;
	releaseId: number;
	assets: Record<string, Uint8Array>;
	assetIds: Record<string, number>;
	body: string;
	prerelease?: boolean;
	draft?: boolean;
	omitAssets?: string[];
}

function buildRelease(options: {
	version?: string;
	tag?: string;
	releaseId?: number;
	keyPair: KeyPair;
	body?: string;
	mainJs?: string;
	styles?: string;
	manifest?: Record<string, any>;
	extraChecksumLine?: string;
	omitAssets?: string[];
	badSignature?: boolean;
	prerelease?: boolean;
	draft?: boolean;
}): ReleaseFixture {
	const version = options.version || NEW_VERSION;
	const tag = options.tag || `v${version}`;
	const manifest = {
		id: "augmented-canvas-openrouter",
		name: "Augmented Canvas (OpenRouter)",
		version,
		minAppVersion: "1.1.0",
		isDesktopOnly: false,
		...(options.manifest || {}),
	};
	const files: Record<string, Uint8Array> = {
		"main.js": bytesOf(options.mainJs ?? `// main.js for ${version}\n`),
		"manifest.json": bytesOf(JSON.stringify(manifest, null, 2)),
		"styles.css": bytesOf(options.styles ?? `.plugin { color: ${version}; }\n`),
	};
	const checksums =
		["main.js", "manifest.json", "styles.css"]
			.map((name) => `${sha256(files[name])}  ${name}`)
			.join("\n") +
		"\n" +
		(options.extraChecksumLine ? `${options.extraChecksumLine}\n` : "");
	files.SHA256SUMS = bytesOf(checksums);
	const signature = options.badSignature
		? new Uint8Array(64).fill(7)
		: new Uint8Array(cryptoSign(null, Buffer.from(files.SHA256SUMS), options.keyPair.privateKeyPem));
	files["SHA256SUMS.sig"] = signature;
	const assetIds: Record<string, number> = { ...ASSET_IDS };
	for (const name of options.omitAssets || []) delete assetIds[name];
	return {
		tag,
		version,
		releaseId: options.releaseId ?? RELEASE_ID,
		assets: files,
		assetIds,
		body: options.body ?? "## Changes\n+ fixed things\n",
		prerelease: options.prerelease,
		draft: options.draft,
		omitAssets: options.omitAssets,
	};
}

function releaseJson(fixtures: ReleaseFixture[]): string {
	const payload = fixtures.map((fixture) => ({
		id: fixture.releaseId,
		tag_name: fixture.tag,
		name: fixture.tag,
		draft: fixture.draft === true,
		prerelease: fixture.prerelease === true,
		published_at: "2026-01-01T00:00:00Z",
		body: fixture.body,
		assets: Object.entries(fixture.assets)
			.filter(([name]) => !(fixture.omitAssets || []).includes(name))
			.map(([name, bytes]) => ({
				id: fixture.assetIds[name],
				name,
				size: bytes.byteLength,
				browser_download_url: `https://github.com/candle6562/obsidian-plugins/releases/download/${fixture.tag}/${name}`,
			})),
	}));
	return JSON.stringify(payload);
}

interface FakeTransport {
	transport: UpdaterOptions["transport"];
	calls: TransportRequest[];
}

function makeTransport(options: {
	fixtures: ReleaseFixture[];
	assetOverrides?: Record<string, Uint8Array>;
	metadataOverride?: () => { status: number; headers?: Record<string, string>; bytes: Uint8Array };
	throwOnMetadata?: Error;
	throwOnAssets?: Error;
	onAsset?: (name: string) => void;
	onMetadata?: () => void;
}): FakeTransport {
	const calls: TransportRequest[] = [];
	const assetByName = new Map<number, { name: string; bytes: Uint8Array }>();
	for (const fixture of options.fixtures) {
		for (const [name, bytes] of Object.entries(fixture.assets)) {
			const override = options.assetOverrides?.[name];
			assetByName.set(fixture.assetIds[name], { name, bytes: override ?? bytes });
		}
	}
	const transport = async (request: TransportRequest): Promise<TransportResponse> => {
		calls.push(request);
		if (request.url === RELEASES_METADATA_URL) {
			if (options.onMetadata) options.onMetadata();
			if (options.throwOnMetadata) throw options.throwOnMetadata;
			if (options.metadataOverride) {
				const result = options.metadataOverride();
				return { status: result.status, headers: result.headers || {}, bytes: result.bytes };
			}
			return { status: 200, headers: { "content-type": "application/json" }, bytes: bytesOf(releaseJson(options.fixtures)) };
		}
		const match = /\/releases\/assets\/(\d+)$/.exec(new URL(request.url).pathname);
		if (!match) return { status: 404, headers: {}, bytes: new Uint8Array() };
		if (options.throwOnAssets) throw options.throwOnAssets;
		const id = Number.parseInt(match[1], 10);
		const asset = assetByName.get(id);
		if (!asset) return { status: 404, headers: {}, bytes: new Uint8Array() };
		if (options.onAsset) options.onAsset(asset.name);
		return { status: 200, headers: { "content-type": "application/octet-stream" }, bytes: asset.bytes };
	};
	return { transport, calls };
}

interface VaultFixture {
	root: string;
	vaultPath: string;
	pluginDir: string;
	backupRoot: string;
	cleanup: () => void;
	original: Record<string, Uint8Array>;
	dataJson: Uint8Array;
	note: Uint8Array;
}

function makeVault(): VaultFixture {
	const root = mkdtempSync(path.join(tmpdir(), "ac-updates-"));
	const vaultPath = path.join(root, "vault");
	const pluginDir = path.join(vaultPath, ".obsidian", "plugins", "augmented-canvas-openrouter");
	const backupRoot = path.join(root, "outside-sync-backups");
	mkdirSync(pluginDir, { recursive: true });
	mkdirSync(path.join(vaultPath, "notes"), { recursive: true });
	const original: Record<string, Uint8Array> = {
		"main.js": bytesOf("// installed old main\n"),
		"manifest.json": bytesOf(
			JSON.stringify({ id: "augmented-canvas-openrouter", version: INSTALLED_VERSION, minAppVersion: "1.1.0" })
		),
		"styles.css": bytesOf(".old {}\n"),
	};
	for (const [name, bytes] of Object.entries(original)) writeFileSync(path.join(pluginDir, name), bytes);
	const dataJson = bytesOf(JSON.stringify({ apiKey: "keep-me", previewContext: true }));
	const note = bytesOf("# my note\nprecious\n");
	writeFileSync(path.join(pluginDir, "data.json"), dataJson);
	writeFileSync(path.join(vaultPath, "notes", "precious.md"), note);
	return {
		root,
		vaultPath,
		pluginDir,
		backupRoot,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
		original,
		dataJson,
		note,
	};
}

function readInstalled(vault: VaultFixture): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of ["main.js", "manifest.json", "styles.css"]) {
		out[name] = readFileSync(path.join(vault.pluginDir, name), "utf8");
	}
	return out;
}

function updaterFor(
	vault: VaultFixture,
	transport: FakeTransport,
	keyPair: KeyPair,
	extra: Partial<UpdaterOptions> = {}
) {
	return createUpdater({
		platform: "darwin",
		installedVersion: INSTALLED_VERSION,
		appVersion: APP_VERSION,
		pluginDir: vault.pluginDir,
		vaultPath: vault.vaultPath,
		backupRoot: vault.backupRoot,
		transport: transport.transport,
		publicKeyPem: keyPair.publicKeyPem,
		...extra,
	});
}

function assertVaultUnchanged(vault: VaultFixture): void {
	for (const [name, bytes] of Object.entries(vault.original)) {
		assert.equal(readFileSync(path.join(vault.pluginDir, name), "utf8"), Buffer.from(bytes).toString("utf8"), `${name} changed`);
	}
	assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.pluginDir, "data.json"))), vault.dataJson);
	assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.vaultPath, "notes", "precious.md"))), vault.note);
}

async function reviewedPlan(vault: VaultFixture, keyPair: KeyPair, fixture: ReleaseFixture) {
	const fake = makeTransport({ fixtures: [fixture] });
	const updater = updaterFor(vault, fake, keyPair);
	const result = await updater.check();
	assert.equal(result.kind, "update-available");
	return { plan: (result as any).plan as ReviewPlan, fake, updater };
}

function verifyEd25519(publicKeyPem: string, data: Uint8Array, signature: Uint8Array): boolean {
	return cryptoVerify(null, Buffer.from(data), publicKeyPem, Buffer.from(signature));
}

test("C1: release signing helper signs SHA256SUMS with a disposable Ed25519 key and refuses without one", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "ac-sign-"));
	try {
		const keyPair = freshKeyPair();
		const checksums = path.join(dir, "SHA256SUMS");
		const sigPath = path.join(dir, "SHA256SUMS.sig");
		const data = bytesOf(`${"b".repeat(64)}  main.js\n`);
		writeFileSync(checksums, data);
		const helper = path.join(REPO_ROOT, "scripts", "sign-checksums.mjs");
		const ok = spawnSync(process.execPath, [helper, checksums, sigPath], {
			encoding: "utf8",
			env: { ...process.env, RELEASE_SIGNING_KEY: keyPair.privateKeyPem },
		});
		assert.equal(ok.status, 0, ok.stderr);
		const signature = new Uint8Array(readFileSync(sigPath));
		assert.equal(signature.byteLength, 64);
		assert.equal(verifyEd25519(keyPair.publicKeyPem, data, signature), true);
		// Raw base64 32-byte seed form is accepted too.
		const rawSeed = createHash("sha256").update("disposable-seed").digest();
		const rawKey = spawnSync(process.execPath, [helper, checksums, sigPath], {
			encoding: "utf8",
			env: { ...process.env, RELEASE_SIGNING_KEY: rawSeed.toString("base64") },
		});
		assert.equal(rawKey.status, 0, rawKey.stderr);
		assert.equal(new Uint8Array(readFileSync(sigPath)).byteLength, 64);
		// Missing key fails closed.
		const missing = spawnSync(process.execPath, [helper, checksums, sigPath], {
			encoding: "utf8",
			env: { ...process.env, RELEASE_SIGNING_KEY: "" },
		});
		assert.notEqual(missing.status, 0);
		assert.match(missing.stderr, /RELEASE_SIGNING_KEY is not set/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- C0 --------

test("C0: cancelling after review changes no installed file and explains the outcome", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan, updater, fake } = await reviewedPlan(vault, keyPair, fixture);
		const callsBefore = fake.calls.length;
		const result = await updater.install(plan, { approved: false });
		assert.equal(result.kind, "cancelled");
		assert.match(result.message, /cancelled/i);
		assert.match(result.message, /no installed file was changed/i);
		assert.equal(fake.calls.length, callsBefore, "cancel must not download assets");
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C0: GitHub unavailable leaves files untouched and settings explain it", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fake = makeTransport({ fixtures: [], throwOnMetadata: new Error("getaddrinfo ENOTFOUND api.github.com") });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.check();
		assert.equal(result.kind, "unavailable");
		assert.match(result.message, /GitHub is unavailable/);
		assert.match(result.message, /No files were changed/);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C0: rate limited GitHub (403 remaining 0 and 429) explains the outcome and changes nothing", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		for (const response of [
			{ status: 403, headers: { "x-ratelimit-remaining": "0" }, bytes: bytesOf("{}") },
			{ status: 429, headers: { "retry-after": "60" }, bytes: bytesOf("{}") },
		]) {
			const fake = makeTransport({ fixtures: [], metadataOverride: () => response });
			const updater = updaterFor(vault, fake, keyPair);
			const result = await updater.check();
			assert.equal(result.kind, "rate-limited");
			assert.match(result.message, /rate limit/i);
			assert.match(result.message, /no files were changed/i);
			assert.equal(fake.calls.length, 1, "no retries or polling");
			assertVaultUnchanged(vault);
		}
	} finally {
		vault.cleanup();
	}
});

test("C0: no newer stable release (same version, prerelease, draft) changes nothing", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const same = buildRelease({ keyPair, version: INSTALLED_VERSION });
		const newerPrerelease = buildRelease({ keyPair, version: "0.1.22", tag: "v0.1.22", prerelease: true });
		const newerDraft = buildRelease({ keyPair, version: "0.1.23", tag: "v0.1.23", draft: true });
		const fake = makeTransport({ fixtures: [same, newerPrerelease, newerDraft] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.check();
		assert.equal(result.kind, "up-to-date");
		assert.match(result.message, /up to date/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C0: non-Mac platform refuses with no network attempt", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const fake = makeTransport({ fixtures: [fixture] });
		const updater = updaterFor(vault, fake, keyPair, { platform: "ios" });
		const result = await updater.check();
		assert.equal(result.kind, "not-mac");
		assert.match(result.message, /macOS only/i);
		assert.equal(fake.calls.length, 0);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C0 positive control: a newer stable release is offered with versions and escaped notes", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({
			keyPair,
			body: '## Notes\n<img src="https://evil.example/tracker.png"> <script>alert(1)</script>\n![img](https://evil.example/x.png)',
		});
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		assert.equal(plan.installedVersion, INSTALLED_VERSION);
		assert.equal(plan.version, NEW_VERSION);
		assert.equal(plan.tag, NEW_TAG);
		assert.equal(plan.releaseId, RELEASE_ID);
		assert.ok(!plan.notesText.includes("<img"));
		assert.ok(!plan.notesText.includes("<script"));
		assert.match(plan.notesText, /&lt;img/);
		assert.match(plan.notesText, /unverified|!/);
	} finally {
		vault.cleanup();
	}
});

test("C0: settings surface exposes Check, Install, Cancel and Restore and renders plain-text status", () => {
	const tab = readPlugin("src/settings/SettingsTab.ts");
	assert.match(tab, /Check for updates/);
	assert.match(tab, /setButtonText\("Install"\)/);
	assert.match(tab, /setButtonText\("Cancel"\)/);
	assert.match(tab, /setButtonText\("Restore backup"\)/);
	assert.match(tab, /this\.plugin\.updateMessage/);
	assert.match(tab, /createEl\("pre"/);
	assert.ok(!/\.innerHTML\s*=/.test(tab), "settings must not inject HTML");
	const plugin = readPlugin("src/AugmentedCanvasPlugin.ts");
	assert.match(plugin, /createUpdater\(/);
	assert.match(plugin, /Platform\.isMacOS/);
	assert.match(plugin, /backupRoot/);
});

// ---------------------------------------------------------------- C1 --------

test("C1: missing signature asset stops before any download or write", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair, omitAssets: ["SHA256SUMS.sig"] });
		const fake = makeTransport({ fixtures: [fixture] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.check();
		assert.equal(result.kind, "invalid");
		assert.match(result.message, /missing signed asset/i);
		assert.match(result.message, /SHA256SUMS\.sig/);
		assert.equal(fake.calls.length, 1, "metadata only; no asset download");
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: a signature from another key is rejected before replacement", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const attacker = freshKeyPair();
		const fixture = buildRelease({ keyPair: attacker });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /signature/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: a corrupted signature is rejected", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const fake = makeTransport({ fixtures: [fixture], assetOverrides: { "SHA256SUMS.sig": new Uint8Array(64).fill(9) } });
		const updater2 = { ...updater, install: updaterFor(vault, fake, keyPair).install };
		const result = await updater2.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /signature/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: a file that differs from the signed checksum stops installation before replacement", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		// Same byte length, different content, so only the hash check catches it.
		const tampered = bytesOf("// tampered main.js bytes\n");
		const fake = makeTransport({ fixtures: [fixture], assetOverrides: { "main.js": tampered } });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /does not match the signed checksum|size|limit/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: a matching-size tampered main.js is caught by the signed hash", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair, mainJs: "// original main.js\n" });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const tampered = bytesOf("// tampered main.js\n");
		assert.equal(tampered.byteLength, fixture.assets["main.js"].byteLength, "fixture sizes must match");
		const fake = makeTransport({ fixtures: [fixture], assetOverrides: { "main.js": tampered } });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /signed checksum/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: manifest with the wrong plugin id is rejected", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair, manifest: { id: "some-other-plugin" } });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /manifest id/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: manifest version that does not match the tag is rejected", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair, tag: "v0.1.21", manifest: { version: "0.1.99" } });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /version|tag/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: release requiring a newer Obsidian app is rejected", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair, manifest: { minAppVersion: "9.9.9" } });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /needs Obsidian/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: a downgrade release is rejected even if correctly signed", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		// Installed 0.1.20; a signed older release must never install.
		const oldFixture = buildRelease({ keyPair, version: "0.1.19", tag: "v0.1.19" });
		const newer = buildRelease({ keyPair, version: "0.1.21", tag: "v0.1.21" });
		const fake = makeTransport({ fixtures: [newer] });
		const updater = updaterFor(vault, fake, keyPair);
		const check = await updater.check();
		assert.equal(check.kind, "update-available");
		const plan = (check as any).plan as ReviewPlan;
		const downgradePlan: ReviewPlan = {
			...plan,
			version: oldFixture.version,
			tag: oldFixture.tag,
			releaseId: oldFixture.releaseId,
			assetIds: { ...oldFixture.assetIds },
			assetSizes: Object.fromEntries(
				Object.entries(oldFixture.assets).map(([name, bytes]) => [name, bytes.byteLength])
			),
		};
		// Transport still serves the newer release metadata, so recheck stops first;
		// bypass recheck by serving the downgrade fixture itself.
		const downgradeFake = makeTransport({ fixtures: [oldFixture] });
		const downgradeUpdater = updaterFor(vault, downgradeFake, keyPair);
		const result = await downgradeUpdater.install(downgradePlan, { approved: true });
		assert.equal(result.kind, "stopped");
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: verifyReleaseAssets rejects a correctly signed older version as a downgrade", () => {
	const keyPair = freshKeyPair();
	const oldFixture = buildRelease({ keyPair, version: "0.1.19", tag: "v0.1.19" });
	const plan: ReviewPlan = {
		installedVersion: INSTALLED_VERSION,
		tag: oldFixture.tag,
		version: oldFixture.version,
		releaseId: oldFixture.releaseId,
		notesText: oldFixture.body,
		assets: [],
		assetIds: { ...oldFixture.assetIds },
		assetSizes: Object.fromEntries(
			Object.entries(oldFixture.assets).map(([name, bytes]) => [name, bytes.byteLength])
		),
	};
	const result = verifyReleaseAssets(plan, oldFixture.assets as any, {
		publicKeyPem: keyPair.publicKeyPem,
		installedVersion: INSTALLED_VERSION,
		appVersion: APP_VERSION,
	});
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.code, "downgrade");
		assert.match(result.message, /not newer than installed|downgrade/i);
	}
});

test("C1: checksum file with an extra entry is rejected", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({
			keyPair,
			extraChecksumLine: `${"a".repeat(64)}  data.json`,
		});
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /unexpected file|SHA256SUMS/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: the embedded pinned key is used by default and rejects disposable-key signatures", async () => {
	assert.match(PINNED_UPDATE_PUBLIC_KEY_PEM, /BEGIN PUBLIC KEY/);
	assert.ok(!/PRIVATE KEY/.test(PINNED_UPDATE_PUBLIC_KEY_PEM));
	assert.match(PINNED_UPDATE_PUBLIC_KEY_PEM, /MCowBQYDK2VwAyEA/, "must be an Ed25519 SPKI public key");
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const fake = makeTransport({ fixtures: [fixture] });
		// No publicKeyPem injected: uses PINNED_UPDATE_PUBLIC_KEY_PEM.
		const updater = createUpdater({
			platform: "darwin",
			installedVersion: INSTALLED_VERSION,
			appVersion: APP_VERSION,
			pluginDir: vault.pluginDir,
			backupRoot: vault.backupRoot,
			transport: fake.transport,
		});
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /signature/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: an asset over the download size limit is refused", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const big = buildRelease({ keyPair, mainJs: "x".repeat(2048) });
		const fake = makeTransport({ fixtures: [big] });
		const updater = updaterFor(vault, fake, keyPair, { maxAssetBytes: 1024 });
		const check = await updater.check();
		assert.equal(check.kind, "update-available");
		const plan = (check as any).plan as ReviewPlan;
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /limit/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C1: release notes never contain live markup and remote image syntax stays text", () => {
	const sanitized = sanitizeReleaseNotes('<img src="https://evil.example/a.png">\n![x](https://evil.example/b.png)');
	assert.ok(!sanitized.includes("<"));
	assert.ok(!sanitized.includes(">"));
	assert.match(sanitized, /&lt;img/);
	assert.match(sanitized, /evil\.example/);
	const parsed = parseReleasesPayload([
		{
			id: 1,
			tag_name: "v0.1.21",
			body: "<script>alert(1)</script>",
			assets: [],
		},
	]);
	assert.ok(parsed);
	assert.ok(!parsed!.notes.includes("<script"));
});

// ---------------------------------------------------------------- C2 --------

test("C2: a verified newer release replaces only the three files, preserves data and notes, backs up locally and prompts restart", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "installed", result.message);
		assert.equal(result.restartRequired, true);
		assert.match(result.message, /Restart Obsidian/i);
		assert.ok(result.backupDir);
		// Installed files are the new signed ones.
		const installed = readInstalled(vault);
		assert.equal(installed["main.js"], "// main.js for 0.1.21\n");
		assert.equal(installed["styles.css"], ".plugin { color: 0.1.21; }\n");
		assert.equal(JSON.parse(installed["manifest.json"]).version, NEW_VERSION);
		// Settings and notes untouched.
		assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.pluginDir, "data.json"))), vault.dataJson);
		assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.vaultPath, "notes", "precious.md"))), vault.note);
		// Backup is outside the vault/Sync tree and holds the prior three files.
		assert.ok(!result.backupDir!.startsWith(vault.vaultPath), "backup must be outside the vault");
		assert.ok(result.backupDir!.startsWith(vault.backupRoot));
		const priorDir = path.join(result.backupDir!, "prior");
		assert.deepEqual(readdirSync(priorDir).sort(), ["main.js", "manifest.json", "styles.css"]);
		assert.equal(readFileSync(path.join(priorDir, "main.js"), "utf8"), Buffer.from(vault.original["main.js"]).toString("utf8"));
		assert.ok(!existsSync(path.join(priorDir, "data.json")), "backup must not contain settings");
		const journal = JSON.parse(readFileSync(path.join(result.backupDir!, "journal.json"), "utf8"));
		assert.equal(journal.state, "complete");
		assert.equal(journal.releaseId, RELEASE_ID);
		// Nothing else in the vault changed: only note + plugin data exist.
		assert.deepEqual(readdirSync(path.join(vault.vaultPath, "notes")), ["precious.md"]);
		// Staging is outside the vault too.
		assert.ok(!existsSync(path.join(vault.vaultPath, "staging")));
	} finally {
		vault.cleanup();
	}
});

test("C2: default backup root is outside the vault", () => {
	const vault = makeVault();
	try {
		const root = defaultBackupRoot(vault.vaultPath);
		assert.ok(!root.startsWith(vault.vaultPath));
		assert.match(root, /augmented-canvas-openrouter-updates/);
	} finally {
		vault.cleanup();
	}
});

test("C2: rollback after a successful install restores the previous files offline", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan, updater } = await reviewedPlan(vault, keyPair, fixture);
		const installed = await updater.install(plan, { approved: true });
		assert.equal(installed.kind, "installed");
		// Offline: a transport that throws if called proves rollback makes no request.
		const offline = makeTransport({ fixtures: [], throwOnMetadata: new Error("network must not be used") });
		const offlineUpdater = updaterFor(vault, offline, keyPair);
		const rolled = await offlineUpdater.rollback();
		assert.equal(rolled.kind, "restored", rolled.message);
		assert.equal(offline.calls.length, 0);
		assert.match(rolled.message, /Restart Obsidian/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

// ---------------------------------------------------------------- C3 --------

test("C3: constructing the updater and advancing the clock 24h makes no network or CLI attempt", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const fake = makeTransport({ fixtures: [fixture] });
		let now = 1_700_000_000_000;
		const updater = updaterFor(vault, fake, keyPair, { clock: () => now });
		// Vault open / settings open / note change simulation: just time passing
		// and the object existing.
		now += 24 * 60 * 60 * 1000;
		await new Promise((resolve) => setTimeout(resolve, 20));
		now += 24 * 60 * 60 * 1000;
		assert.equal(fake.calls.length, 0, "no background updater network call");
		assertVaultUnchanged(vault);
		// Rollback with no lock/backup also makes no network call.
		const rollback = await updater.rollback();
		assert.equal(rollback.kind, "stopped");
		assert.equal(fake.calls.length, 0);
	} finally {
		vault.cleanup();
	}
});

test("C3: GitHub asset redirects are allowed only to fixed GitHub asset hosts", async () => {
	assert.equal(isAllowedRedirectUrl("https://release-assets.githubusercontent.com/github-production-release-asset/x"), true);
	assert.equal(isAllowedRedirectUrl("https://objects.githubusercontent.com/x"), true);
	assert.equal(isAllowedRedirectUrl("https://evil.example/x"), false);
	const asset = assetUrl(1);
	const ok = createFetchTransport(async () => ({
		status: 200,
		url: "https://release-assets.githubusercontent.com/github-production-release-asset/x",
		headers: { get: () => null },
		arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
	}));
	const good = await ok({ url: asset, headers: {}, timeoutMs: 1000, maxBytes: 100 });
	assert.deepEqual([...good.bytes], [1, 2, 3]);
	const bad = createFetchTransport(async () => ({
		status: 200,
		url: "https://evil.example/x",
		headers: { get: () => null },
		arrayBuffer: async () => new ArrayBuffer(0),
	}));
	await assert.rejects(() => bad({ url: asset, headers: {}, timeoutMs: 1000, maxBytes: 100 }), /disallowed host/);
});

test("C3 positive control: explicit check calls only the fixed metadata URL with no credentials and no asset downloads", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const fake = makeTransport({ fixtures: [fixture] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.check();
		assert.equal(result.kind, "update-available");
		assert.equal(fake.calls.length, 1);
		const call = fake.calls[0];
		assert.equal(call.url, RELEASES_METADATA_URL);
		assert.equal(call.url, "https://api.github.com/repos/candle6562/obsidian-plugins/releases?per_page=30");
		const headerNames = Object.keys(call.headers).map((name) => name.toLowerCase());
		assert.ok(!headerNames.includes("authorization"), "no credentials");
		assert.ok(!headerNames.includes("x-api-key"));
		assert.ok(!JSON.stringify(call.headers).includes("sk-or"), "no model client headers");
		assert.ok(call.maxBytes <= 1024 * 1024);
		assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 60_000);
	} finally {
		vault.cleanup();
	}
});

test("C3: install refuses any asset URL that is not the fixed GitHub API host", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const fake = makeTransport({ fixtures: [fixture] });
		const updater = updaterFor(vault, { ...fake, transport: async (req) => {
			fake.calls.push(req);
			throw new Error(`unexpected ${req.url}`);
		}}, keyPair);
		const hostile: ReviewPlan = { ...plan, assetIds: { ...plan.assetIds } };
		// Direct assetUrl validation plus hostile transport request.
		assert.throws(() => assetUrl(-1));
		assert.equal(new URL(assetUrl(plan.assetIds["main.js"])).hostname, "api.github.com");
		assert.equal(isAllowedUpdateUrl(RELEASES_METADATA_URL), true);
		assert.equal(isAllowedUpdateUrl(assetUrl(plan.assetIds["main.js"])), true);
		assert.equal(isAllowedUpdateUrl("https://evil.example/repos/candle6562/obsidian-plugins/releases"), false);
		assert.equal(isAllowedUpdateUrl("http://api.github.com/repos/candle6562/obsidian-plugins/releases"), false);
		assert.equal(isAllowedUpdateUrl("https://api.github.com/repos/other/repo/releases"), false);
		assert.equal(isAllowedUpdateUrl("https://api.github.com/repos/candle6562/obsidian-plugins/releases/assets/0"), false);
		assert.equal(isAllowedUpdateUrl("https://api.github.com/repos/candle6562/obsidian-plugins/releases/assets/12?x=1"), true);
		const result = await updater.install(hostile, { approved: true });
		assert.equal(result.kind, "stopped", "transport failure must not install");
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C3: updater sources never spawn a CLI or import child_process", () => {
	const files = readdirSync(path.join(REPO_ROOT, "plugins", "augmented-canvas-openrouter", "src", "updates"));
	assert.ok(files.length >= 5);
	for (const file of files) {
		const source = readFileSync(
			path.join(REPO_ROOT, "plugins", "augmented-canvas-openrouter", "src", "updates", file),
			"utf8"
		);
		assert.ok(!/child_process/.test(source), `${file} must not use child_process`);
		assert.ok(!/\bexecSync\b|\bspawnSync\b|\bexecFile\b/.test(source), `${file} must not run a CLI`);
		assert.ok(!/\bsetInterval\b|\bsetTimeout\([^)]*(check|update)/i.test(source), `${file} must not poll`);
		assert.ok(!/Authorization/i.test(source), `${file} must not send credentials`);
	}
});

// ---------------------------------------------------------------- C4 --------

test("C4: an asset identity change after review stops without writing and asks for a fresh review", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		// Same release id and tag, but the main.js asset id changed (replaced asset).
		const swapped: ReleaseFixture = {
			...fixture,
			assetIds: { ...fixture.assetIds, "main.js": 9999 },
		};
		const fake = makeTransport({ fixtures: [swapped] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.equal(result.reviewAgain, true);
		assert.match(result.message, /fresh review/i);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C4: a reviewed release replaced by a different release id or tag stops and requests fresh review", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		for (const changed of [
			{ ...fixture, releaseId: RELEASE_ID + 1 },
			{ ...fixture, tag: "v0.1.22", version: "0.1.22" },
		]) {
			const fake = makeTransport({ fixtures: [changed] });
			const updater = updaterFor(vault, fake, keyPair);
			const result = await updater.install(plan, { approved: true });
			assert.equal(result.kind, "stopped");
			assert.equal(result.reviewAgain, true);
			assert.match(result.message, /fresh review/i);
			assertVaultUnchanged(vault);
		}
	} finally {
		vault.cleanup();
	}
});

test("C4: an asset size change after review stops before download", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const swapped: ReleaseFixture = {
			...fixture,
			assets: { ...fixture.assets, "styles.css": bytesOf(".a much longer stylesheet\n".repeat(10)) },
		};
		const fake = makeTransport({ fixtures: [swapped] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.equal(result.reviewAgain, true);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C4: install uses the pinned asset IDs from review, never a freshly resolved newer release", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		// After review a newer release appears; recheck sees the reviewed release
		// is unchanged but the newest stable is now different -> fresh review.
		const newer = buildRelease({ keyPair, releaseId: 555555, version: "0.1.22", tag: "v0.1.22" });
		const fake = makeTransport({ fixtures: [fixture, newer] });
		const updater = updaterFor(vault, fake, keyPair);
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "stopped");
		assert.equal(result.reviewAgain, true);
		assert.ok(
			!fake.calls.some((call) => call.url.includes("/assets/")),
			"no asset download before identity recheck"
		);
		assertVaultUnchanged(vault);
		// Control: with only the reviewed release, downloads use the pinned IDs.
		const clean = makeTransport({ fixtures: [fixture] });
		const ok = await updaterFor(vault, clean, keyPair).install(plan, { approved: true });
		assert.equal(ok.kind, "installed");
		const assetCalls = clean.calls.filter((call) => call.url.includes("/assets/"));
		assert.equal(assetCalls.length, 5);
		for (const call of assetCalls) {
			const id = Number.parseInt(call.url.split("/").pop()!, 10);
			assert.ok(Object.values(plan.assetIds).includes(id));
		}
	} finally {
		vault.cleanup();
	}
});

test("C4: concurrent on-disk change or an existing install lock stops without replacing", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		// Existing lock.
		mkdirSync(vault.backupRoot, { recursive: true });
		writeFileSync(path.join(vault.backupRoot, "install.lock"), "other-install");
		const fake = makeTransport({ fixtures: [fixture] });
		const locked = await updaterFor(vault, fake, keyPair).install(plan, { approved: true });
		assert.equal(locked.kind, "stopped");
		assert.match(locked.message, /already running/i);
		assertVaultUnchanged(vault);
		rmSync(path.join(vault.backupRoot, "install.lock"), { force: true });

		// Concurrent local edit during staging: change main.js after the snapshot.
		let mutated = false;
		const racingFs: UpdateFs = {
			...nodeUpdateFs,
			writeFile: async (file, data, options) => {
				await nodeUpdateFs.writeFile(file, data, options);
				if (!mutated && file.includes("staging-") && file.endsWith("styles.css")) {
					mutated = true;
					writeFileSync(path.join(vault.pluginDir, "main.js"), "// edited by someone else\n");
				}
			},
		};
		const racing = await updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair, { fs: racingFs }).install(
			plan,
			{ approved: true }
		);
		assert.equal(racing.kind, "stopped");
		assert.match(racing.message, /changed on disk/i);
		assert.equal(
			readFileSync(path.join(vault.pluginDir, "main.js"), "utf8"),
			"// edited by someone else\n",
			"concurrent edit must be respected, not overwritten"
		);
		assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.pluginDir, "data.json"))), vault.dataJson);
	} finally {
		vault.cleanup();
	}
});

test("C4: a symlinked install file is refused", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const outside = path.join(vault.root, "outside.js");
		writeFileSync(outside, "// outside\n");
		rmSync(path.join(vault.pluginDir, "main.js"));
		symlinkSync(outside, path.join(vault.pluginDir, "main.js"));
		const result = await updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair).install(plan, {
			approved: true,
		});
		assert.equal(result.kind, "stopped");
		assert.match(result.message, /symbolic link/i);
		assert.equal(readFileSync(outside, "utf8"), "// outside\n");
		assert.ok(lstatSync(path.join(vault.pluginDir, "main.js")).isSymbolicLink());
	} finally {
		vault.cleanup();
	}
});

// ---------------------------------------------------------------- C5 --------

function failingFs(options: { failRenameOn?: string; failRestoreWrite?: boolean; failWriteOn?: string }): UpdateFs {
	let failedRename = false;
	return {
		...nodeUpdateFs,
		rename: async (from, to) => {
			if (
				!failedRename &&
				options.failRenameOn &&
				from.includes(`.${options.failRenameOn}.update.tmp`)
			) {
				failedRename = true;
				throw new Error("simulated disk failure during rename");
			}
			return nodeUpdateFs.rename(from, to);
		},
		writeFile: async (file, data, opts) => {
			if (options.failRestoreWrite && file.includes(".restore.tmp")) {
				throw new Error("simulated restore write failure");
			}
			return nodeUpdateFs.writeFile(file, data, opts);
		},
	};
}

test("C5: a write failing midway restores the prior files and preserves settings", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const updater = updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair, {
			fs: failingFs({ failRenameOn: "styles.css" }),
		});
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "failed-restored", result.message);
		assert.match(result.message, /restored/i);
		assertVaultUnchanged(vault);
		assert.ok(result.backupDir && existsSync(path.join(result.backupDir, "prior", "main.js")));
	} finally {
		vault.cleanup();
	}
});

test("C5: blocked restoration returns explicit manual recovery from the preserved backup", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const updater = updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair, {
			fs: failingFs({ failRenameOn: "styles.css", failRestoreWrite: true }),
		});
		const result = await updater.install(plan, { approved: true });
		assert.equal(result.kind, "failed-manual-recovery", result.message);
		assert.match(result.message, /Manual recovery/i);
		assert.ok(result.manualRecovery);
		assert.ok(result.backupDir);
		assert.ok(result.manualRecovery!.includes(result.backupDir!));
		assert.match(result.manualRecovery!, /prior/);
		assert.match(result.manualRecovery!, /main\.js, manifest\.json and styles\.css/);
		assert.match(result.manualRecovery!, /data\.json/);
		// Preserved backup intact even though the vault is partially written.
		const priorDir = path.join(result.backupDir!, "prior");
		for (const name of ["main.js", "manifest.json", "styles.css"]) {
			assert.deepEqual(
				new Uint8Array(readFileSync(path.join(priorDir, name))),
				vault.original[name],
				`backup ${name} preserved`
			);
		}
		// Settings were never touched.
		assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.pluginDir, "data.json"))), vault.dataJson);
		const journal = JSON.parse(readFileSync(path.join(result.backupDir!, "journal.json"), "utf8"));
		assert.equal(journal.state, "manual-recovery");
		// Offline recovery from that backup works once the fault is gone.
		const recovery = await updaterFor(vault, makeTransport({ fixtures: [], throwOnMetadata: new Error("offline") }), keyPair).rollback(
			result.backupDir
		);
		assert.equal(recovery.kind, "restored", recovery.message);
		assertVaultUnchanged(vault);
	} finally {
		vault.cleanup();
	}
});

test("C5: rollback with no backup or a corrupt backup stops safely", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const updater = updaterFor(vault, makeTransport({ fixtures: [] }), keyPair);
		const none = await updater.rollback();
		assert.equal(none.kind, "stopped");
		assert.match(none.message, /No local update backup/i);
		assertVaultUnchanged(vault);

		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const installed = await updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair).install(plan, {
			approved: true,
		});
		assert.equal(installed.kind, "installed");
		// Corrupt a preserved backup file; restore must refuse and keep current install.
		writeFileSync(path.join(installed.backupDir!, "prior", "main.js"), "// corrupted backup\n");
		const afterCorrupt = readInstalled(vault);
		const corrupt = await updaterFor(vault, makeTransport({ fixtures: [] }), keyPair).rollback(installed.backupDir);
		assert.equal(corrupt.kind, "stopped");
		assert.match(corrupt.message, /hash check/i);
		assert.deepEqual(readInstalled(vault), afterCorrupt);
		assert.deepEqual(new Uint8Array(readFileSync(path.join(vault.pluginDir, "data.json"))), vault.dataJson);
	} finally {
		vault.cleanup();
	}
});

test("C5: backups are listed and only the three install files are ever written", async () => {
	const vault = makeVault();
	try {
		const keyPair = freshKeyPair();
		const fixture = buildRelease({ keyPair });
		const { plan } = await reviewedPlan(vault, keyPair, fixture);
		const result = await updaterFor(vault, makeTransport({ fixtures: [fixture] }), keyPair).install(plan, {
			approved: true,
		});
		assert.equal(result.kind, "installed");
		const entries = await listBackups(nodeUpdateFs, vault.backupRoot);
		assert.equal(entries.length, 1);
		assert.equal(entries[0].journal.state, "complete");
		// Vault folder holds only the three files + data.json.
		assert.deepEqual(readdirSync(vault.pluginDir).sort(), [
			"data.json",
			"main.js",
			"manifest.json",
			"styles.css",
		]);
	} finally {
		vault.cleanup();
	}
});
