// Signature, checksum and identity verification for a reviewed release.
// Built-in Ed25519 only: no new npm dependency, no release-supplied key.

import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from "node:crypto";
import { PLUGIN_ID, manifestMatchesRelease, type ReviewPlan } from "./release.ts";
import { isNewerStable, satisfiesMinAppVersion } from "./semver.ts";
import { ASSET_NAMES } from "./transport.ts";

export const REQUIRED_FILES = ["main.js", "manifest.json", "styles.css"] as const;

/**
 * Pinned Ed25519 release public key. The private key is held only in the
 * protected `release-signing` GitHub environment (secret RELEASE_SIGNING_KEY);
 * it is never in this repo, the build or the client. A signature made with any
 * other key fails verification.
 */
export const PINNED_UPDATE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAI5HA0YQoLXPYrO+V6fmhl8TiFemhJvpf9Xg7LlSXF5w=
-----END PUBLIC KEY-----`;

export interface LoadedAssets {
	[name: string]: Uint8Array;
	"main.js": Uint8Array;
	"manifest.json": Uint8Array;
	"styles.css": Uint8Array;
	SHA256SUMS: Uint8Array;
	"SHA256SUMS.sig": Uint8Array;
}

export type VerifyFailureCode =
	| "missing-signature"
	| "bad-signature"
	| "bad-checksums"
	| "hash-mismatch"
	| "wrong-plugin-id"
	| "wrong-tag"
	| "wrong-version"
	| "downgrade"
	| "incompatible-app"
	| "malformed-manifest";

export type VerifyResult =
	| { ok: true; manifest: Record<string, any>; hashes: Record<string, string> }
	| { ok: false; code: VerifyFailureCode; message: string };

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).digest("hex");
}

function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** Parse `sha256sum` output strictly: exactly the three install files. */
export function parseChecksums(
	text: string
): { ok: true; hashes: Record<string, string> } | { ok: false; message: string } {
	const hashes: Record<string, string> = {};
	const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim().length > 0);
	for (const line of lines) {
		const match = /^([0-9a-fA-F]{64})[ \t]+\*?([A-Za-z0-9._-]+)$/.exec(line.trim());
		if (!match) return { ok: false, message: "SHA256SUMS has an unexpected line." };
		const hex = match[1].toLowerCase();
		const name = match[2];
		if (!(REQUIRED_FILES as readonly string[]).includes(name)) {
			return { ok: false, message: `SHA256SUMS names an unexpected file: ${name}` };
		}
		if (hashes[name]) return { ok: false, message: `SHA256SUMS repeats ${name}.` };
		hashes[name] = hex;
	}
	for (const name of REQUIRED_FILES) {
		if (!hashes[name]) return { ok: false, message: `SHA256SUMS is missing ${name}.` };
	}
	if (Object.keys(hashes).length !== REQUIRED_FILES.length) {
		return { ok: false, message: "SHA256SUMS lists unexpected files." };
	}
	return { ok: true, hashes };
}

function loadPublicKey(publicKeyPem: string): KeyObject {
	return createPublicKey({ key: publicKeyPem, format: "pem" });
}

/** Verify an Ed25519 signature over the exact SHA256SUMS bytes. */
export function verifyChecksumSignature(
	checksumBytes: Uint8Array,
	signatureBytes: Uint8Array,
	publicKeyPem: string
): boolean {
	if (!signatureBytes || signatureBytes.byteLength !== 64) return false;
	try {
		const key = loadPublicKey(publicKeyPem);
		if (key.asymmetricKeyType !== "ed25519") return false;
		return cryptoVerify(
			null,
			Buffer.from(checksumBytes.buffer, checksumBytes.byteOffset, checksumBytes.byteLength),
			key,
			Buffer.from(signatureBytes.buffer, signatureBytes.byteOffset, signatureBytes.byteLength)
		);
	} catch {
		return false;
	}
}

export interface VerifyContext {
	publicKeyPem: string;
	installedVersion: string;
	appVersion: string;
}

/** Verify everything before any installed file is touched. */
export function verifyReleaseAssets(
	plan: ReviewPlan,
	assets: LoadedAssets,
	context: VerifyContext
): VerifyResult {
	const signature = assets["SHA256SUMS.sig"];
	if (!signature || signature.byteLength === 0) {
		return { ok: false, code: "missing-signature", message: "Release is unsigned: SHA256SUMS.sig is missing." };
	}
	if (!verifyChecksumSignature(assets.SHA256SUMS, signature, context.publicKeyPem)) {
		return {
			ok: false,
			code: "bad-signature",
			message: "Release signature does not match the pinned update key. Installation stopped.",
		};
	}
	const parsed = parseChecksums(decodeUtf8(assets.SHA256SUMS));
	if (!parsed.ok) {
		return { ok: false, code: "bad-checksums", message: `${parsed.message} Installation stopped.` };
	}
	for (const name of REQUIRED_FILES) {
		if (sha256Hex(assets[name]) !== parsed.hashes[name]) {
			return {
				ok: false,
				code: "hash-mismatch",
				message: `Downloaded ${name} does not match the signed checksum. Installation stopped.`,
			};
		}
	}
	let manifest: Record<string, any>;
	try {
		const decoded = JSON.parse(decodeUtf8(assets["manifest.json"]));
		if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("not object");
		manifest = decoded as Record<string, any>;
	} catch {
		return { ok: false, code: "malformed-manifest", message: "Downloaded manifest.json is not valid JSON. Installation stopped." };
	}
	if (manifest.id !== PLUGIN_ID) {
		return {
			ok: false,
			code: "wrong-plugin-id",
			message: `Release manifest id is ${JSON.stringify(manifest.id)}, expected ${PLUGIN_ID}. Installation stopped.`,
		};
	}
	if (!manifestMatchesRelease(manifest, plan)) {
		return {
			ok: false,
			code: "wrong-version",
			message: `Release manifest version does not match tag ${plan.tag}. Installation stopped.`,
		};
	}
	const tagVersion = plan.tag.startsWith("v") ? plan.tag.slice(1) : "";
	if (tagVersion !== plan.version || manifest.version !== plan.version) {
		return {
			ok: false,
			code: "wrong-tag",
			message: `Release tag ${plan.tag} does not match reviewed version ${plan.version}. Installation stopped.`,
		};
	}
	if (!isNewerStable(context.installedVersion, manifest.version)) {
		return {
			ok: false,
			code: "downgrade",
			message: `Release ${manifest.version} is not newer than installed ${context.installedVersion}. Installation stopped.`,
		};
	}
	if (typeof manifest.minAppVersion !== "string" || !satisfiesMinAppVersion(context.appVersion, manifest.minAppVersion)) {
		return {
			ok: false,
			code: "incompatible-app",
			message: `Release needs Obsidian ${JSON.stringify(manifest.minAppVersion)}; this app is ${context.appVersion}. Installation stopped.`,
		};
	}
	return { ok: true, manifest, hashes: parsed.hashes };
}

export const ASSET_FILE_NAMES = ASSET_NAMES;
