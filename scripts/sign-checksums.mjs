#!/usr/bin/env node
// Sign a release SHA256SUMS file with the Ed25519 release key.
//
//   RELEASE_SIGNING_KEY=<base64 seed | PEM PKCS8> \
//     node scripts/sign-checksums.mjs <SHA256SUMS> <SHA256SUMS.sig>
//
// Only the protected `release` environment's signing job runs this. The secret
// is read from the environment, never written or printed; the output is the raw
// 64-byte Ed25519 signature over the exact SHA256SUMS bytes.

import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function fail(message) {
	console.error(`sign-checksums: ${message}`);
	process.exit(1);
}

const [inputPath, outputPath, ...rest] = process.argv.slice(2);
if (!inputPath || !outputPath || rest.length > 0) {
	fail("usage: sign-checksums.mjs <SHA256SUMS> <SHA256SUMS.sig>");
}

const rawKey = process.env.RELEASE_SIGNING_KEY;
if (!rawKey || !rawKey.trim()) {
	fail("RELEASE_SIGNING_KEY is not set; refusing to sign");
}

function privateKeyFrom(value) {
	const text = value.trim();
	if (text.includes("-----BEGIN")) {
		return createPrivateKey({ key: text, format: "pem" });
	}
	// Raw base64 32-byte Ed25519 seed (what `generateKeyPairSync` exports as
	// the raw private key, and what the provisioning guide stores as a secret).
	const seed = Buffer.from(text, "base64");
	if (seed.byteLength !== 32) {
		throw new Error("RELEASE_SIGNING_KEY must be a base64-encoded 32-byte Ed25519 seed or a PKCS8 PEM");
	}
	const der = Buffer.concat([PKCS8_ED25519_PREFIX, seed]);
	return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

let key;
try {
	key = privateKeyFrom(rawKey);
} catch (error) {
	fail(error instanceof Error ? error.message : "RELEASE_SIGNING_KEY is not a valid Ed25519 key");
}
if (key.asymmetricKeyType !== "ed25519") {
	fail("RELEASE_SIGNING_KEY is not an Ed25519 key");
}

let bytes;
try {
	bytes = readFileSync(inputPath);
} catch {
	fail(`cannot read checksums file: ${inputPath}`);
}
if (bytes.byteLength === 0) fail("checksums file is empty");

const signature = sign(null, bytes, key);
if (signature.byteLength !== 64) fail("unexpected signature length");

// Self-verify with the derived public key before writing anything.
const publicKey = createPublicKey(key);
if (!verify(null, bytes, publicKey, signature)) {
	fail("signature self-check failed");
}

writeFileSync(outputPath, signature);
console.log(`sign-checksums: signed ${inputPath} -> ${outputPath} (ed25519)`);
