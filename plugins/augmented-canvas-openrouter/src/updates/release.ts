// Release metadata parsing and review planning. Metadata only: no asset bytes
// are downloaded here. Release notes are untrusted text and never HTML.

import {
	ASSET_NAMES,
	assetUrl,
	fetchBounded,
	metadataHeaders,
	metadataUrl,
	MAX_METADATA_BYTES,
	DEFAULT_TIMEOUT_MS,
	type UpdateTransport,
} from "./transport.ts";
import { parseStableVersion, parseTagVersion, isNewerStable, compareVersions } from "./semver.ts";

export const PLUGIN_ID = "augmented-canvas-openrouter";

export interface ReleaseAsset {
	id: number;
	name: string;
	size: number;
	url: string;
}

export interface ReleaseCandidate {
	releaseId: number;
	tag: string;
	version: string;
	notes: string;
	publishedAt: string;
	assets: Record<string, ReleaseAsset>;
	missingAssets: string[];
}

/** A reviewed candidate pinned by IDs. Install never resolves a fresh latest. */
export interface ReviewedRelease {
	releaseId: number;
	tag: string;
	version: string;
	notes: string;
	assetIds: Record<string, number>;
	assetSizes: Record<string, number>;
	notesHtml?: never;
}

export interface ReviewPlan {
	installedVersion: string;
	tag: string;
	version: string;
	releaseId: number;
	notesText: string;
	assets: ReleaseAsset[];
	assetIds: Record<string, number>;
	assetSizes: Record<string, number>;
}

export type CheckOutcome =
	| { kind: "not-mac" | "unavailable" | "rate-limited" | "up-to-date" | "no-stable" | "invalid"; message: string }
	| { kind: "update-available"; message: string; plan: ReviewPlan };

/** Escape untrusted release notes to inert plain text. No markup survives. */
export function sanitizeReleaseNotes(raw: unknown): string {
	const text = typeof raw === "string" ? raw : "";
	// Strip control characters except newline/tab, then escape markup so any
	// <img>, <script> or remote resource syntax renders as literal text.
	const cleaned = text
		.replace(/\r\n?/g, "\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
	const escaped = cleaned
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
	return escaped.slice(0, 20_000);
}

function asRecord(value: unknown): Record<string, any> {
	return value && typeof value === "object" ? (value as Record<string, any>) : {};
}

/** Parse the releases list and return the newest stable release, or null. */
export function parseReleasesPayload(payload: unknown): ReleaseCandidate | null {
	if (!Array.isArray(payload)) return null;
	const candidates: ReleaseCandidate[] = [];
	for (const raw of payload) {
		const entry = asRecord(raw);
		if (entry.draft === true || entry.prerelease === true) continue;
		if (typeof entry.tag_name !== "string") continue;
		const parsed = parseTagVersion(entry.tag_name);
		if (!parsed) continue;
		if (typeof entry.id !== "number" || !Number.isSafeInteger(entry.id) || entry.id <= 0) continue;
		const version = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
		const listed = Array.isArray(entry.assets) ? entry.assets : [];
		const assets: Record<string, ReleaseAsset> = {};
		const missingAssets: string[] = [];
		for (const name of ASSET_NAMES) {
			const matches = listed.filter((asset: unknown) => asRecord(asset).name === name);
			if (matches.length !== 1) {
				missingAssets.push(name);
				continue;
			}
			const asset = asRecord(matches[0]);
			const id = asset.id;
			const size = asset.size;
			if (
				typeof id !== "number" ||
				!Number.isSafeInteger(id) ||
				id <= 0 ||
				typeof size !== "number" ||
				!Number.isSafeInteger(size) ||
				size < 0
			) {
				missingAssets.push(name);
				continue;
			}
			assets[name] = { id, name, size, url: assetUrl(id) };
		}
		candidates.push({
			releaseId: entry.id,
			tag: entry.tag_name,
			version,
			notes: sanitizeReleaseNotes(entry.body),
			publishedAt: typeof entry.published_at === "string" ? entry.published_at : "",
			assets,
			missingAssets,
		});
	}
	if (!candidates.length) return null;
	candidates.sort((a, b) => {
		const av = parseStableVersion(a.version)!;
		const bv = parseStableVersion(b.version)!;
		return compareVersions(bv, av);
	});
	return candidates[0];
}

/** The tag/version in a downloaded manifest must match the reviewed release. */
export function manifestMatchesRelease(manifest: unknown, plan: { version: string }): boolean {
	const entry = asRecord(manifest);
	if (entry.id !== PLUGIN_ID) return false;
	if (typeof entry.version !== "string") return false;
	return entry.version.trim() === plan.version;
}

function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** Fetch metadata only, pick the newest stable release newer than installed. */
export async function checkForUpdate(options: {
	transport: UpdateTransport;
	installedVersion: string;
	now?: () => number;
}): Promise<CheckOutcome> {
	const fetched = await fetchBounded(options.transport, {
		url: metadataUrl(),
		headers: metadataHeaders(),
		timeoutMs: DEFAULT_TIMEOUT_MS,
		maxBytes: MAX_METADATA_BYTES,
	});
	if (!fetched.ok) {
		if (fetched.kind === "rate-limited") return { kind: "rate-limited", message: fetched.message };
		if (fetched.kind === "timeout") return { kind: "unavailable", message: fetched.message };
		return { kind: "unavailable", message: fetched.message };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(decodeUtf8(fetched.bytes));
	} catch {
		return { kind: "invalid", message: "GitHub returned unreadable release metadata. No files were changed." };
	}
	const candidate = parseReleasesPayload(payload);
	if (!candidate) {
		return { kind: "no-stable", message: "No newer stable release was found. No files were changed." };
	}
	if (!isNewerStable(options.installedVersion, candidate.version)) {
		return {
			kind: "up-to-date",
			message: `You are up to date (installed ${options.installedVersion}, latest stable ${candidate.version}). No files were changed.`,
		};
	}
	if (candidate.missingAssets.length > 0) {
		return {
			kind: "invalid",
			message: `Release ${candidate.tag} is missing signed asset(s): ${candidate.missingAssets.join(", ")}. Installation stopped; no files were changed.`,
		};
	}
	const assetIds: Record<string, number> = {};
	const assetSizes: Record<string, number> = {};
	for (const name of ASSET_NAMES) {
		assetIds[name] = candidate.assets[name].id;
		assetSizes[name] = candidate.assets[name].size;
	}
	const plan: ReviewPlan = {
		installedVersion: options.installedVersion,
		tag: candidate.tag,
		version: candidate.version,
		releaseId: candidate.releaseId,
		notesText: candidate.notes,
		assets: ASSET_NAMES.map((name) => candidate.assets[name]),
		assetIds,
		assetSizes,
	};
	return {
		kind: "update-available",
		message: `Update available: ${options.installedVersion} → ${candidate.version} (${candidate.tag}). Review the notes and choose Install or Cancel.`,
		plan,
	};
}

/**
 * Re-fetch release metadata and confirm the reviewed release is unchanged.
 * Returns null when identity changed; install must then ask for a fresh review.
 */
export async function recheckReviewedRelease(options: {
	transport: UpdateTransport;
	plan: ReviewPlan;
}): Promise<{ ok: true; candidate: ReleaseCandidate } | { ok: false; reason: string }> {
	const fetched = await fetchBounded(options.transport, {
		url: metadataUrl(),
		headers: metadataHeaders(),
		timeoutMs: DEFAULT_TIMEOUT_MS,
		maxBytes: MAX_METADATA_BYTES,
	});
	if (!fetched.ok) {
		return { ok: false, reason: `${fetched.message} Request a fresh review before installing.` };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(decodeUtf8(fetched.bytes));
	} catch {
		return { ok: false, reason: "GitHub returned unreadable release metadata. Request a fresh review." };
	}
	if (!Array.isArray(payload)) {
		return { ok: false, reason: "GitHub returned unexpected release metadata. Request a fresh review." };
	}
	const match = payload
		.map((entry) => asRecord(entry))
		.find((entry) => entry.id === options.plan.releaseId);
	if (!match) {
		return { ok: false, reason: "The reviewed release is no longer listed. Request a fresh review." };
	}
	if (match.draft === true || match.prerelease === true) {
		return { ok: false, reason: "The reviewed release changed state. Request a fresh review." };
	}
	if (match.tag_name !== options.plan.tag) {
		return { ok: false, reason: "The reviewed release tag changed. Request a fresh review." };
	}
	const listed = Array.isArray(match.assets) ? match.assets.map((a) => asRecord(a)) : [];
	for (const name of ASSET_NAMES) {
		const expected = options.plan.assetIds[name];
		const expectedSize = options.plan.assetSizes[name];
		const matches = listed.filter((asset) => asset.name === name);
		if (matches.length !== 1) {
			return { ok: false, reason: `The reviewed asset ${name} is missing or duplicated. Request a fresh review.` };
		}
		const asset = matches[0];
		if (asset.id !== expected || asset.size !== expectedSize) {
			return { ok: false, reason: `The reviewed asset ${name} changed identity. Request a fresh review.` };
		}
	}
	if (match.tag_name !== options.plan.tag) {
		return { ok: false, reason: "The reviewed release tag changed. Request a fresh review." };
	}
	// Make sure the payload still resolves to the same version and is not newer.
	const candidate = parseReleasesPayload(payload);
	if (!candidate || candidate.releaseId !== options.plan.releaseId || candidate.version !== options.plan.version) {
		return { ok: false, reason: "The reviewed release no longer matches the resolved stable release. Request a fresh review." };
	}
	return { ok: true, candidate };
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return bytesEqual(a, b);
}
