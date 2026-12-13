// Context access guards. Explicitly selected context is always allowed.
// Folder-wide and vault-wide context require a separate, explicit opt-in.

export type ContextKind = "selected-note" | "folder" | "vault" | "recent-files";

export interface ContextOptIns {
	allowFolderProcessing: boolean;
	allowVaultWideContext: boolean;
}

export interface ContextDecision {
	allowed: boolean;
	kind: ContextKind;
	reason: string;
}

export function evaluateContextRequest(
	kind: ContextKind,
	optIns: ContextOptIns
): ContextDecision {
	switch (kind) {
		case "selected-note":
			return {
				allowed: true,
				kind,
				reason: "Explicitly selected note context",
			};
		case "folder":
			return {
				allowed: optIns.allowFolderProcessing === true,
				kind,
				reason:
					optIns.allowFolderProcessing === true
						? "Folder processing enabled in settings"
						: "Folder processing is off. Enable 'Allow folder processing' in settings to send a whole folder.",
			};
		case "vault":
			return {
				allowed: optIns.allowVaultWideContext === true,
				kind,
				reason:
					optIns.allowVaultWideContext === true
						? "Vault-wide context enabled in settings"
						: "Vault-wide context is off. Enable 'Allow vault-wide context' in settings to read unrelated notes.",
			};
		case "recent-files":
			return {
				allowed: optIns.allowVaultWideContext === true,
				kind,
				reason:
					optIns.allowVaultWideContext === true
						? "Recent-file context enabled in settings"
						: "Recent-file context is off. Enable 'Allow vault-wide context' in settings to read recently modified notes.",
			};
		default:
			return { allowed: false, kind, reason: `Unknown context kind: ${kind}` };
	}
}

/** Throwing form used by actions: a refusal never reaches the network. */
export function assertContextAllowed(
	kind: ContextKind,
	optIns: ContextOptIns
): void {
	const decision = evaluateContextRequest(kind, optIns);
	if (!decision.allowed) throw new Error(decision.reason);
}
