// Stable release version helpers for the Mac updater.
// Only exact `X.Y.Z` tags count; pre-releases and build metadata are rejected.

export interface StableVersion {
	major: number;
	minor: number;
	patch: number;
}

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseStableVersion(value: string): StableVersion | null {
	const match = STABLE.exec(value.trim());
	if (!match) return null;
	const [major, minor, patch] = match.slice(1).map((part) => Number.parseInt(part, 10));
	if (![major, minor, patch].every((part) => Number.isSafeInteger(part) && part >= 0)) {
		return null;
	}
	return { major, minor, patch };
}

/** Parse a stable version out of a release tag like `v1.2.3`. */
export function parseTagVersion(tag: string): StableVersion | null {
	const value = tag.trim();
	if (!value.startsWith("v")) return null;
	return parseStableVersion(value.slice(1));
}

export function compareVersions(a: StableVersion, b: StableVersion): -1 | 0 | 1 {
	for (const key of ["major", "minor", "patch"] as const) {
		if (a[key] < b[key]) return -1;
		if (a[key] > b[key]) return 1;
	}
	return 0;
}

/** True only when candidate is a stable version strictly newer than installed. */
export function isNewerStable(installed: string, candidate: string): boolean {
	const from = parseStableVersion(installed);
	const to = parseStableVersion(candidate);
	if (!from || !to) return false;
	return compareVersions(to, from) === 1;
}

/** True when `candidate` would be a downgrade relative to `installed`. */
export function isDowngrade(installed: string, candidate: string): boolean {
	const from = parseStableVersion(installed);
	const to = parseStableVersion(candidate);
	if (!from || !to) return true;
	return compareVersions(to, from) === -1;
}

/** Compare an app version like `1.8.7` (dotted numeric) against a manifest minimum. */
export function satisfiesMinAppVersion(appVersion: string, minAppVersion: string): boolean {
	const app = parseLooseVersion(appVersion);
	const min = parseLooseVersion(minAppVersion);
	if (!app || !min) return false;
	return compareVersions(app, min) >= 0;
}

function parseLooseVersion(value: string): StableVersion | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
	if (!match) return null;
	const [major, minor, patch] = match.slice(1).map((part) => Number.parseInt(part, 10));
	if (![major, minor, patch].every((part) => Number.isSafeInteger(part) && part >= 0)) {
		return null;
	}
	return { major, minor, patch };
}
