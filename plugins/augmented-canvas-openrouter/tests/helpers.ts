import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = path.dirname(TESTS_DIR);
export const REPO_ROOT = path.dirname(path.dirname(PLUGIN_DIR));

export function readPlugin(relative: string): string {
	return readFileSync(path.join(PLUGIN_DIR, relative), "utf8");
}

export function readRepo(relative: string): string {
	return readFileSync(path.join(REPO_ROOT, relative), "utf8");
}

export function pluginJson<T = any>(relative: string): T {
	return JSON.parse(readPlugin(relative)) as T;
}

export function existsPlugin(relative: string): boolean {
	try {
		readPlugin(relative);
		return true;
	} catch {
		return false;
	}
}
