// Fixed public GitHub Releases transport for the updater.
//
// Unauthenticated, no credentials, no model-client headers, no CLI, no retry or
// polling. Bounded response size and time. Everything is pure/injected so tests
// can drive it with a mock transport and simulated clocks.

export const RELEASES_REPO = "candle6562/obsidian-plugins";
export const RELEASES_API_BASE = "https://api.github.com/repos/candle6562/obsidian-plugins";
export const RELEASES_METADATA_URL = `${RELEASES_API_BASE}/releases?per_page=30`;
export const ASSET_API_PREFIX = `${RELEASES_API_BASE}/releases/assets/`;

export const MAX_METADATA_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 16 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 20_000;

export const ASSET_NAMES = ["main.js", "manifest.json", "styles.css", "SHA256SUMS", "SHA256SUMS.sig"] as const;

export interface TransportRequest {
	url: string;
	headers: Record<string, string>;
	timeoutMs: number;
	maxBytes: number;
}

export interface TransportResponse {
	status: number;
	headers: Record<string, string>;
	bytes: Uint8Array;
}

/** Injectable transport. Throws on network failure / timeout / oversize. */
export type UpdateTransport = (request: TransportRequest) => Promise<TransportResponse>;

export type FetchResult =
	| { ok: true; status: number; headers: Record<string, string>; bytes: Uint8Array }
	| { ok: false; kind: "unavailable" | "rate-limited" | "too-large" | "timeout" | "blocked"; message: string };

export function metadataUrl(): string {
	return RELEASES_METADATA_URL;
}

export function assetUrl(assetId: number): string {
	if (!Number.isSafeInteger(assetId) || assetId <= 0) {
		throw new Error("invalid asset id");
	}
	return `${ASSET_API_PREFIX}${assetId}`;
}

/** Refuse any URL that is not the fixed public Releases API or a pinned asset. */
export function isAllowedUpdateUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:") return false;
		if (parsed.hostname !== "api.github.com") return false;
		if (parsed.username || parsed.password) return false;
		if (parsed.origin + parsed.pathname === RELEASES_METADATA_URL) return true;
		if (parsed.origin + parsed.pathname === `${RELEASES_API_BASE}/releases`) return true;
		return /^\/repos\/candle6562\/obsidian-plugins\/releases\/assets\/[1-9]\d*$/.test(parsed.pathname);
	} catch {
		return false;
	}
}

export function metadataHeaders(): Record<string, string> {
	return {
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
}

export function assetHeaders(): Record<string, string> {
	return {
		Accept: "application/octet-stream",
		"X-GitHub-Api-Version": "2022-11-28",
	};
}

function lowerHeaders(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
	return out;
}

/**
 * One bounded request. Never retries, never follows to another host, never
 * attaches credentials, and classifies offline / rate limit responses so the
 * settings page can explain the outcome.
 */
export async function fetchBounded(
	transport: UpdateTransport,
	request: TransportRequest
): Promise<FetchResult> {
	if (!isAllowedUpdateUrl(request.url)) {
		return { ok: false, kind: "blocked", message: "Update URL is not the fixed public GitHub Releases API." };
	}
	if (request.maxBytes > MAX_ASSET_BYTES) {
		return { ok: false, kind: "too-large", message: "Update download limit exceeded." };
	}
	try {
		const response = await transport({
			url: request.url,
			headers: { ...request.headers },
			timeoutMs: Math.min(request.timeoutMs, DEFAULT_TIMEOUT_MS * 3),
			maxBytes: request.maxBytes,
		});
		const headers = lowerHeaders(response.headers || {});
		if (response.bytes.byteLength > request.maxBytes) {
			return { ok: false, kind: "too-large", message: "Update response is larger than the allowed limit." };
		}
		if (response.status === 403 || response.status === 429) {
			const remaining = headers["x-ratelimit-remaining"];
			if (response.status === 429 || remaining === "0") {
				return {
					ok: false,
					kind: "rate-limited",
					message: "GitHub rate limit reached. Try again later; no files were changed.",
				};
			}
			return { ok: false, kind: "unavailable", message: `GitHub returned HTTP ${response.status}; no files were changed.` };
		}
		if (response.status !== 200) {
			return { ok: false, kind: "unavailable", message: `GitHub returned HTTP ${response.status}; no files were changed.` };
		}
		return { ok: true, status: response.status, headers, bytes: response.bytes };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const kind = /timeout|timed out|abort/i.test(message) ? "timeout" : "unavailable";
		return {
			ok: false,
			kind,
			message: `GitHub is unavailable (${message}). No files were changed.`,
		};
	}
}

export interface HttpResponseLike {
	status: number;
	url?: string;
	headers?: { get(name: string): string | null } | Record<string, string>;
	arrayBuffer(): Promise<ArrayBuffer>;
}

export type FetchLikeUpdate = (
	url: string,
	init: { method: "GET"; headers: Record<string, string>; redirect: "follow"; signal?: AbortSignal }
) => Promise<HttpResponseLike>;

export function isAllowedRedirectUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
		return [
			"api.github.com",
			"github.com",
			"objects.githubusercontent.com",
			"release-assets.githubusercontent.com",
		].includes(parsed.hostname);
	} catch {
		return false;
	}
}

function readHeader(
	headers: HttpResponseLike["headers"],
	name: string
): string {
	if (!headers) return "";
	if (typeof (headers as any).get === "function") return (headers as any).get(name) ?? "";
	const record = headers as Record<string, string>;
	for (const [key, value] of Object.entries(record)) {
		if (key.toLowerCase() === name.toLowerCase()) return value;
	}
	return "";
}

/** Default browser/Electron transport. GitHub asset redirects are followed, then the final host is checked. */
export function createFetchTransport(fetchImpl?: FetchLikeUpdate): UpdateTransport {
	const impl = fetchImpl || (globalThis.fetch as unknown as FetchLikeUpdate | undefined);
	return async (request) => {
		if (!impl) throw new Error("fetch is unavailable");
		const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
		const timer = controller
			? setTimeout(() => controller.abort(), request.timeoutMs)
			: null;
		try {
			const response = await impl(request.url, {
				method: "GET",
				headers: request.headers,
				redirect: "follow",
				signal: controller?.signal,
			});
			if (!isAllowedRedirectUrl(response.url || request.url)) {
				throw new Error("update redirected to a disallowed host");
			}
			const buffer = await response.arrayBuffer();
			const bytes = new Uint8Array(buffer);
			if (bytes.byteLength > request.maxBytes) {
				throw new Error("response too large");
			}
			const headers: Record<string, string> = {};
			for (const name of ["x-ratelimit-remaining", "x-ratelimit-reset", "content-type"]) {
				const value = readHeader(response.headers, name);
				if (value) headers[name] = value;
			}
			return { status: response.status, headers, bytes };
		} finally {
			if (timer) clearTimeout(timer);
		}
	};
}
