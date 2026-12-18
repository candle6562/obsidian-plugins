// Mac-only, user-confirmed signed updater.
//
// Nothing here runs on a timer, vault open, note change or settings open: the
// only network path is an explicit check() (metadata only) and install() after
// approval. No CLI, no credentials, no new npm dependencies.

import {
	MAX_ASSET_BYTES,
	ASSET_NAMES,
	assetHeaders,
	assetUrl,
	fetchBounded,
	type UpdateTransport,
} from "./transport.ts";
import { checkForUpdate, recheckReviewedRelease, type CheckOutcome, type ReviewPlan } from "./release.ts";
import { PINNED_UPDATE_PUBLIC_KEY_PEM, verifyReleaseAssets, type LoadedAssets } from "./verify.ts";
import {
	acquireLock,
	assertNoLinks,
	backupInstalledFiles,
	stageVerifiedAssets,
	replaceInstalledFiles,
	rollbackFromBackup,
	currentFileHashes,
	nodeUpdateFs,
	defaultBackupRoot,
	type UpdateFs,
} from "./storage.ts";

export interface UpdaterOptions {
	platform: string;
	installedVersion: string;
	appVersion: string;
	pluginDir: string;
	vaultPath?: string;
	backupRoot?: string;
	transport: UpdateTransport;
	publicKeyPem?: string;
	fs?: UpdateFs;
	clock?: () => number;
	timeoutMs?: number;
	maxAssetBytes?: number;
}

export type CheckResult = CheckOutcome;

export interface InstallResult {
	kind: "installed" | "cancelled" | "stopped" | "failed-restored" | "failed-manual-recovery";
	message: string;
	backupDir?: string;
	restartRequired?: boolean;
	reviewAgain?: boolean;
	manualRecovery?: string;
}

export interface RollbackResult {
	kind: "restored" | "stopped";
	message: string;
	backupDir?: string;
}

export function createUpdater(options: UpdaterOptions) {
	const fs = options.fs || nodeUpdateFs;
	const clock = options.clock || (() => Date.now());
	const publicKeyPem = options.publicKeyPem || PINNED_UPDATE_PUBLIC_KEY_PEM;
	const backupRoot =
		options.backupRoot || defaultBackupRoot(options.vaultPath || options.pluginDir);
	const timeoutMs = options.timeoutMs ?? 20_000;
	const maxAssetBytes = Math.min(options.maxAssetBytes ?? MAX_ASSET_BYTES, MAX_ASSET_BYTES);

	return {
		/** Metadata-only explicit check. Never downloads assets or writes files. */
		async check(): Promise<CheckResult> {
			if (options.platform !== "darwin") {
				return {
					kind: "not-mac",
					message: "In-app updates are macOS only. On other platforms install releases manually; no files were changed.",
				};
			}
			return checkForUpdate({
				transport: options.transport,
				installedVersion: options.installedVersion,
				now: clock,
			});
		},

		/** Install only after explicit approval of a reviewed release. */
		async install(
			plan: ReviewPlan,
			approval: { approved: boolean }
		): Promise<InstallResult> {
			if (options.platform !== "darwin") {
				return {
					kind: "stopped",
					message: "In-app updates are macOS only. No files were changed.",
				};
			}
			if (!approval || approval.approved !== true) {
				return {
					kind: "cancelled",
					message: "Install cancelled. No installed file was changed.",
				};
			}
			const lock = await acquireLock(fs, backupRoot);
			if (!lock.ok) return { kind: "stopped", message: lock.message };
			try {
				const recheck = await recheckReviewedRelease({ transport: options.transport, plan });
				if (!recheck.ok) {
					return { kind: "stopped", message: recheck.reason, reviewAgain: true };
				}
				const downloaded = await downloadAssets(plan, options.transport, maxAssetBytes, timeoutMs);
				if (!downloaded.ok) {
					return { kind: "stopped", message: downloaded.message };
				}
				const verified = verifyReleaseAssets(plan, downloaded.assets, {
					publicKeyPem,
					installedVersion: options.installedVersion,
					appVersion: options.appVersion,
				});
				if (!verified.ok) {
					return { kind: "stopped", message: verified.message };
				}
				// Recheck identity again right before touching the vault: a release
				// or asset that changed while bytes were downloading must not install.
				const recheckAgain = await recheckReviewedRelease({ transport: options.transport, plan });
				if (!recheckAgain.ok) {
					return { kind: "stopped", message: recheckAgain.reason, reviewAgain: true };
				}
				const links = await assertNoLinks(fs, options.pluginDir);
				if (!links.ok) return { kind: "stopped", message: links.message };

				const before = await currentFileHashes(fs, options.pluginDir);
				const now = clock();
				const staged = await stageVerifiedAssets({
					fs,
					backupRoot,
					releaseId: plan.releaseId,
					now,
					assets: downloaded.assets,
				});
				if (!staged.ok) return { kind: "stopped", message: staged.message };
				const backup = await backupInstalledFiles({
					fs,
					pluginDir: options.pluginDir,
					backupRoot,
					releaseId: plan.releaseId,
					version: plan.version,
					tag: plan.tag,
					newHashes: verified.hashes,
					now,
				});
				if (!backup.ok) return { kind: "stopped", message: backup.message };
				// Concurrent change between the snapshot and the backup is refused.
				for (const name of Object.keys(before)) {
					if (String(before[name]) !== String(backup.journal.priorHashes[name])) {
						return {
							kind: "stopped",
							message: `${name} changed on disk before installation. No installed file was replaced.`,
							backupDir: backup.backupDir,
						};
					}
				}
				const replaced = await replaceInstalledFiles({
					fs,
					pluginDir: options.pluginDir,
					backupDir: backup.backupDir,
					journal: backup.journal,
					staged: staged.staged,
					prior: backup.prior,
				});
				if (replaced.ok) {
					return {
						kind: "installed",
						message: `Installed v${plan.version}. Restart Obsidian to activate it. Backup kept at ${replaced.backupDir} (outside Sync).`,
						backupDir: replaced.backupDir,
						restartRequired: true,
					};
				}
				if (replaced.restored) {
					return {
						kind: "failed-restored",
						message: replaced.message,
						backupDir: replaced.backupDir,
					};
				}
				return {
					kind: "failed-manual-recovery",
					message: replaced.message,
					backupDir: replaced.backupDir,
					manualRecovery: replaced.manualRecovery,
				};
			} finally {
				await lock.release();
			}
		},

		/** Offline restore of the prior three files; never touches settings. */
		async rollback(backupDir?: string): Promise<RollbackResult> {
			if (options.platform !== "darwin") {
				return {
					kind: "stopped",
					message: "In-app rollback is macOS only. No files were changed.",
				};
			}
			const lock = await acquireLock(fs, backupRoot);
			if (!lock.ok) return { kind: "stopped", message: lock.message };
			try {
				const result = await rollbackFromBackup({ fs, backupRoot, backupDir });
				if (!result.ok) return { kind: "stopped", message: result.message };
				return {
					kind: "restored",
					message: `Restored the previous plugin files from ${result.backupDir}. Restart Obsidian to apply.`,
					backupDir: result.backupDir,
				};
			} finally {
				await lock.release();
			}
		},
	};
}

async function downloadAssets(
	plan: ReviewPlan,
	transport: UpdateTransport,
	maxAssetBytes: number,
	timeoutMs: number
): Promise<{ ok: true; assets: LoadedAssets } | { ok: false; message: string }> {
	const assets: Record<string, Uint8Array> = {};
	for (const name of ASSET_NAMES) {
		const id = plan.assetIds[name];
		const expectedSize = plan.assetSizes[name];
		const limit = Math.min(maxAssetBytes, expectedSize > maxAssetBytes ? maxAssetBytes : expectedSize);
		if (expectedSize > maxAssetBytes) {
			return { ok: false, message: `Release asset ${name} exceeds the ${maxAssetBytes} byte download limit. Installation stopped.` };
		}
		const fetched = await fetchBounded(transport, {
			url: assetUrl(id),
			headers: assetHeaders(),
			timeoutMs,
			maxBytes: limit,
		});
		if (!fetched.ok) {
			return { ok: false, message: `${name}: ${fetched.message}` };
		}
		if (fetched.bytes.byteLength !== expectedSize) {
			return {
				ok: false,
				message: `Downloaded ${name} size (${fetched.bytes.byteLength}) does not match the reviewed asset size (${expectedSize}). Installation stopped.`,
			};
		}
		assets[name] = fetched.bytes;
	}
	return { ok: true, assets: assets as unknown as LoadedAssets };
}

export type Updater = ReturnType<typeof createUpdater>;
