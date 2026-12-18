// Local staging, backups, replacement journal and offline recovery.
//
// Backups and the journal live outside the vault/Sync. Only the three install
// files are ever touched; data.json and vault notes are never written.

import * as nodeFs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { REQUIRED_FILES, sha256Hex } from "./verify.ts";

export interface FsStat {
	isSymbolicLink(): boolean;
	isFile(): boolean;
	isDirectory(): boolean;
}

export interface UpdateFs {
	readFile(file: string): Promise<Uint8Array>;
	writeFile(file: string, data: Uint8Array, options?: { flag?: string }): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	mkdir(dir: string, options?: { recursive?: boolean }): Promise<void>;
	readdir(dir: string): Promise<string[]>;
	rm(target: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
	lstat(target: string): Promise<FsStat>;
}

export const nodeUpdateFs: UpdateFs = {
	readFile: async (file) => new Uint8Array(await nodeFs.readFile(file)),
	writeFile: async (file, data, options) =>
		nodeFs.writeFile(file, Buffer.from(data.buffer, data.byteOffset, data.byteLength), options?.flag ? { flag: options.flag } : undefined),
	rename: async (from, to) => nodeFs.rename(from, to),
	mkdir: async (dir, options) => {
		await nodeFs.mkdir(dir, options?.recursive ? { recursive: true } : undefined);
	},
	readdir: async (dir) => nodeFs.readdir(dir),
	rm: async (target, options) => nodeFs.rm(target, { recursive: options?.recursive ?? false, force: options?.force ?? false }),
	lstat: async (target) => nodeFs.lstat(target),
};

export const INSTALL_FILES = REQUIRED_FILES;
export const JOURNAL_FILE = "journal.json";
export const LOCK_FILE = "install.lock";

export interface InstallJournal {
	state: "prepared" | "replacing" | "complete" | "restored" | "manual-recovery";
	releaseId: number;
	version: string;
	tag: string;
	pluginDir: string;
	backupDir: string;
	priorHashes: Record<string, string | null>;
	newHashes: Record<string, string>;
	written: string[];
	createdAt: number;
	error?: string;
}

export type StorageResult<T> = { ok: true } & T | { ok: false; code: string; message: string };

function isNotFound(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as any).code === "ENOENT");
}

function hexEqual(a: string, b: string): boolean {
	return a === b;
}

/** Default backup root outside the vault and outside Sync. */
export function defaultBackupRoot(vaultPath: string): string {
	const digest = createHash("sha256").update(vaultPath).digest("hex").slice(0, 16);
	const base =
		process.platform === "darwin"
			? path.join(os.homedir(), "Library", "Application Support", "augmented-canvas-openrouter-updates")
			: path.join(os.homedir(), ".augmented-canvas-openrouter-updates");
	return path.join(base, digest);
}

/** Refuse symlinks for the plugin dir and every install file. */
export async function assertNoLinks(
	fs: UpdateFs,
	pluginDir: string
): Promise<{ ok: true } | { ok: false; message: string }> {
	try {
		const dirStat = await fs.lstat(pluginDir);
		if (dirStat.isSymbolicLink()) {
			return { ok: false, message: "Plugin directory is a symbolic link. Refusing to write." };
		}
		if (!dirStat.isDirectory()) {
			return { ok: false, message: "Plugin directory is not a directory. Refusing to write." };
		}
	} catch (error) {
		if (isNotFound(error)) {
			return { ok: false, message: "Plugin directory does not exist. Install the plugin manually first." };
		}
		return { ok: false, message: `Cannot inspect plugin directory: ${String(error)}` };
	}
	for (const name of INSTALL_FILES) {
		const full = path.join(pluginDir, name);
		try {
			const stat = await fs.lstat(full);
			if (stat.isSymbolicLink()) {
				return { ok: false, message: `${name} is a symbolic link. Refusing to write.` };
			}
			if (!stat.isFile()) {
				return { ok: false, message: `${name} is not a regular file. Refusing to write.` };
			}
		} catch (error) {
			if (!isNotFound(error)) {
				return { ok: false, message: `Cannot inspect ${name}: ${String(error)}` };
			}
		}
	}
	return { ok: true };
}

export async function currentFileHashes(
	fs: UpdateFs,
	pluginDir: string
): Promise<Record<string, string | null>> {
	const hashes: Record<string, string | null> = {};
	for (const name of INSTALL_FILES) {
		try {
			hashes[name] = sha256Hex(await fs.readFile(path.join(pluginDir, name)));
		} catch (error) {
			if (isNotFound(error)) hashes[name] = null;
			else throw error;
		}
	}
	return hashes;
}

async function pathExists(fs: UpdateFs, file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if (isNotFound(error)) return false;
		throw error;
	}
}

/** Stage verified bytes in a staging dir outside the vault, re-reading each. */
export async function stageVerifiedAssets(options: {
	fs: UpdateFs;
	backupRoot: string;
	releaseId: number;
	now: number;
	assets: Partial<Record<string, Uint8Array>>;
}): Promise<StorageResult<{ staged: Record<string, Uint8Array>; stagingDir: string }>> {
	const stagingDir = path.join(options.backupRoot, `staging-${options.releaseId}-${options.now}`);
	await options.fs.mkdir(path.join(options.backupRoot), { recursive: true });
	await options.fs.mkdir(stagingDir, { recursive: true });
	const staged: Record<string, Uint8Array> = {};
	for (const name of INSTALL_FILES) {
		const bytes = options.assets[name];
		if (!bytes) {
			return { ok: false, code: "missing-asset", message: `Missing verified asset ${name}. Installation stopped.` };
		}
		const file = path.join(stagingDir, name);
		await options.fs.writeFile(file, bytes);
		const readBack = await options.fs.readFile(file);
		if (sha256Hex(readBack) !== sha256Hex(bytes)) {
			return { ok: false, code: "staging-corrupt", message: `Staged ${name} did not read back correctly. Installation stopped.` };
		}
		staged[name] = readBack;
	}
	return { ok: true, staged, stagingDir };
}

/** Back up the current three files and write a recovery journal. */
export async function backupInstalledFiles(options: {
	fs: UpdateFs;
	pluginDir: string;
	backupRoot: string;
	releaseId: number;
	version: string;
	tag: string;
	newHashes: Record<string, string>;
	now: number;
	onAfterBackup?: (backupDir: string, journal: InstallJournal) => void | Promise<void>;
}): Promise<StorageResult<{ backupDir: string; journal: InstallJournal; prior: Record<string, Uint8Array | null> }>> {
	const backupDir = path.join(options.backupRoot, `backup-${options.releaseId}-${options.now}`);
	await options.fs.mkdir(options.backupRoot, { recursive: true });
	await options.fs.mkdir(path.join(backupDir, "prior"), { recursive: true });
	const prior: Record<string, Uint8Array | null> = {};
	const priorHashes: Record<string, string | null> = {};
	for (const name of INSTALL_FILES) {
		const source = path.join(options.pluginDir, name);
		let bytes: Uint8Array | null = null;
		try {
			bytes = await options.fs.readFile(source);
		} catch (error) {
			if (!isNotFound(error)) throw error;
		}
		prior[name] = bytes;
		priorHashes[name] = bytes ? sha256Hex(bytes) : null;
		if (bytes) {
			await options.fs.writeFile(path.join(backupDir, "prior", name), bytes);
			const readBack = await options.fs.readFile(path.join(backupDir, "prior", name));
			if (sha256Hex(readBack) !== priorHashes[name]) {
				return { ok: false, code: "backup-corrupt", message: `Backup of ${name} did not verify. Installation stopped.` };
			}
		}
	}
	const journal: InstallJournal = {
		state: "prepared",
		releaseId: options.releaseId,
		version: options.version,
		tag: options.tag,
		pluginDir: options.pluginDir,
		backupDir,
		priorHashes,
		newHashes: options.newHashes,
		written: [],
		createdAt: options.now,
	};
	await writeJournal(options.fs, backupDir, journal);
	if (options.onAfterBackup) await options.onAfterBackup(backupDir, journal);
	return { ok: true, backupDir, journal, prior };
}

export async function writeJournal(fs: UpdateFs, backupDir: string, journal: InstallJournal): Promise<void> {
	const bytes = new TextEncoder().encode(JSON.stringify(journal, null, 2));
	await fs.writeFile(path.join(backupDir, JOURNAL_FILE), bytes);
}

export function manualRecoveryInstructions(backupDir: string): string {
	return [
		"Automatic restore failed. Your prior files are preserved; recover offline:",
		`1. Open the backup folder: ${backupDir}`,
		`2. Copy main.js, manifest.json and styles.css from ${path.join(backupDir, "prior")} into your vault's .obsidian/plugins/augmented-canvas-openrouter/ folder (replace existing files).`,
		"3. Do NOT copy or delete data.json; that keeps your settings.",
		"4. Restart Obsidian.",
	].join("\n");
}

async function restoreFilesFrom(
	fs: UpdateFs,
	pluginDir: string,
	prior: Record<string, Uint8Array | null>
): Promise<void> {
	for (const name of INSTALL_FILES) {
		const target = path.join(pluginDir, name);
		const bytes = prior[name];
		if (bytes === null || bytes === undefined) {
			await fs.rm(target, { force: true });
			continue;
		}
		const temp = path.join(pluginDir, `.${name}.restore.tmp`);
		await fs.writeFile(temp, bytes);
		await fs.rename(temp, target);
	}
	for (const name of INSTALL_FILES) {
		const bytes = prior[name];
		const target = path.join(pluginDir, name);
		if (bytes === null || bytes === undefined) {
			if (await pathExists(fs, target)) throw new Error(`${name} should have been removed`);
			continue;
		}
		const readBack = await fs.readFile(target);
		if (sha256Hex(readBack) !== sha256Hex(bytes)) throw new Error(`${name} did not restore`);
	}
}

export interface ReplaceResult {
	ok: boolean;
	restored?: boolean;
	manualRecovery?: string;
	backupDir?: string;
	message: string;
}

/** Replace exactly the three install files, journaling each step. */
export async function replaceInstalledFiles(options: {
	fs: UpdateFs;
	pluginDir: string;
	backupDir: string;
	journal: InstallJournal;
	staged: Record<string, Uint8Array>;
	prior: Record<string, Uint8Array | null>;
	onBeforeWrite?: (name: string) => void | Promise<void>;
}): Promise<ReplaceResult> {
	const { fs, pluginDir, backupDir, journal, staged, prior } = options;
	const links = await assertNoLinks(fs, pluginDir);
	if (!links.ok) return { ok: false, backupDir, message: links.message };
	const current = await currentFileHashes(fs, pluginDir);
	for (const name of INSTALL_FILES) {
		if (!hexEqual(String(current[name]), String(journal.priorHashes[name]))) {
			await writeJournal(fs, backupDir, { ...journal, state: "restored", error: "concurrent change" });
			return {
				ok: false,
				backupDir,
				message: `${name} changed on disk while updating. Installation stopped; no installed file was replaced.`,
			};
		}
	}
	journal.state = "replacing";
	await writeJournal(fs, backupDir, journal);
	try {
		for (const name of INSTALL_FILES) {
			if (options.onBeforeWrite) await options.onBeforeWrite(name);
			const target = path.join(pluginDir, name);
			const before = await fs.readFile(target).catch((error) => {
				if (isNotFound(error)) return null;
				throw error;
			});
			if (before !== null && sha256Hex(before) !== journal.priorHashes[name]) {
				throw new Error(`${name} changed concurrently`);
			}
			const temp = path.join(pluginDir, `.${name}.update.tmp`);
			await fs.writeFile(temp, staged[name]);
			await fs.rename(temp, target);
			journal.written.push(name);
			await writeJournal(fs, backupDir, journal);
		}
		for (const name of INSTALL_FILES) {
			const installed = await fs.readFile(path.join(pluginDir, name));
			if (sha256Hex(installed) !== journal.newHashes[name]) {
				throw new Error(`${name} did not install correctly`);
			}
		}
		journal.state = "complete";
		await writeJournal(fs, backupDir, journal);
		return { ok: true, backupDir, message: `Installed ${journal.version}. Restart Obsidian to activate it.` };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		journal.error = reason;
		try {
			await restoreFilesFrom(fs, pluginDir, prior);
			journal.state = "restored";
			await writeJournal(fs, backupDir, journal);
			return {
				ok: false,
				restored: true,
				backupDir,
				message: `Update failed (${reason}). Prior files were restored; restart Obsidian.`,
			};
		} catch (restoreError) {
			const restoreReason = restoreError instanceof Error ? restoreError.message : String(restoreError);
			journal.state = "manual-recovery";
			journal.error = `${reason}; restore failed: ${restoreReason}`;
			await writeJournal(fs, backupDir, journal).catch(() => undefined);
			return {
				ok: false,
				restored: false,
				backupDir,
				manualRecovery: manualRecoveryInstructions(backupDir),
				message: `Update failed and automatic restore was blocked (${restoreReason}). Manual recovery is required.`,
			};
		}
	}
}

export interface BackupEntry {
	backupDir: string;
	journal: InstallJournal;
}

export async function listBackups(fs: UpdateFs, backupRoot: string): Promise<BackupEntry[]> {
	let names: string[] = [];
	try {
		names = await fs.readdir(backupRoot);
	} catch (error) {
		if (isNotFound(error)) return [];
		throw error;
	}
	const entries: BackupEntry[] = [];
	for (const name of names.sort()) {
		if (!name.startsWith("backup-")) continue;
		const backupDir = path.join(backupRoot, name);
		try {
			const raw = new TextDecoder().decode(await fs.readFile(path.join(backupDir, JOURNAL_FILE)));
			const journal = JSON.parse(raw) as InstallJournal;
			if (journal && typeof journal === "object" && journal.backupDir === backupDir) entries.push({ backupDir, journal });
		} catch {
			// Ignore unreadable/partial backup folders.
		}
	}
	entries.sort((a, b) => (a.journal.createdAt ?? 0) - (b.journal.createdAt ?? 0));
	return entries;
}

/** Offline restore of the most recent backup that has prior files preserved. */
export async function rollbackFromBackup(options: {
	fs: UpdateFs;
	backupRoot: string;
	backupDir?: string;
}): Promise<StorageResult<{ backupDir: string; restored: string[] }>> {
	const entries = await listBackups(options.fs, options.backupRoot);
	const entry = options.backupDir
		? entries.find((item) => item.backupDir === options.backupDir)
		: [...entries].reverse().find((item) => item.journal.state !== "restored");
	if (!entry) {
		return { ok: false, code: "no-backup", message: "No local update backup was found to restore." };
	}
	const links = await assertNoLinks(options.fs, entry.journal.pluginDir);
	if (!links.ok) return { ok: false, code: "unsafe-target", message: links.message };
	const prior: Record<string, Uint8Array | null> = {};
	for (const name of INSTALL_FILES) {
		const file = path.join(entry.backupDir, "prior", name);
		if (!(await pathExists(options.fs, file))) {
			if (entry.journal.priorHashes[name] !== null) {
				return { ok: false, code: "backup-missing", message: `Backup is missing ${name}. Recovery stopped.` };
			}
			prior[name] = null;
			continue;
		}
		const bytes = await options.fs.readFile(file);
		if (sha256Hex(bytes) !== entry.journal.priorHashes[name]) {
			return { ok: false, code: "backup-corrupt", message: `Backup ${name} failed its hash check. Recovery stopped.` };
		}
		prior[name] = bytes;
	}
	try {
		await restoreFilesFrom(options.fs, entry.journal.pluginDir, prior);
	} catch (error) {
		return {
			ok: false,
			code: "restore-blocked",
			message: `${error instanceof Error ? error.message : String(error)}. ${manualRecoveryInstructions(entry.backupDir)}`,
		};
	}
	const journal: InstallJournal = { ...entry.journal, state: "restored", error: undefined };
	await writeJournal(options.fs, entry.backupDir, journal);
	return {
		ok: true,
		backupDir: entry.backupDir,
		restored: [...INSTALL_FILES],
	};
}

/** Exclusive lock so two installs/rollbacks cannot interleave. */
export async function acquireLock(
	fs: UpdateFs,
	backupRoot: string
): Promise<StorageResult<{ release: () => Promise<void> }>> {
	await fs.mkdir(backupRoot, { recursive: true });
	const lockPath = path.join(backupRoot, LOCK_FILE);
	try {
		await fs.writeFile(lockPath, new TextEncoder().encode(String(Date.now())), { flag: "wx" });
	} catch {
		return {
			ok: false,
			code: "busy",
			message: "Another update or restore is already running. No files were changed.",
		};
	}
	return {
		ok: true,
		release: async () => {
			try {
				await fs.rm(lockPath, { force: true });
			} catch {
				// Lock cleanup is best-effort.
			}
		},
	};
}
