// Per-device Codex state. Kept OUT of the synced vault settings (`data.json`):
// the opt-in, provider choice, verified executable and per-model effort live in
// a small localStorage record on this machine only. On mobile (or when no
// device storage exists) the state is read-only default: OpenRouter, disabled.

import {
	DEFAULT_CODEX_MODEL,
	isEffortSupported,
	isSupportedCodexModel,
	type Effort,
	type Provider,
} from "./policy.ts";

export const DEVICE_STATE_KEY = "augmented-canvas-openrouter.codex.device.v1";

export interface SetupSnapshot {
	/** Last manual "Check setup" result. Only that action probes the CLI. */
	checkedAt?: string;
	ok: boolean;
	version?: string;
	login?: "chatgpt" | "api-key" | "none" | "unknown";
	model?: string;
	effort?: Effort;
	issues?: string[];
}

export interface CodexDeviceState {
	/** Explicit opt-in on this Mac; off by default. */
	enabled: boolean;
	/** Provider for Ask AI on this device. OpenRouter stays the default. */
	provider: Provider;
	codexModel: string;
	/** Reasoning effort per Codex model; each model keeps its own choice. */
	effortByModel: Record<string, Effort>;
	lastSetup?: SetupSnapshot;
}

export interface StorageLike {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
	removeItem?(key: string): void;
}

export const DEFAULT_DEVICE_STATE: CodexDeviceState = {
	enabled: false,
	provider: "openrouter",
	codexModel: DEFAULT_CODEX_MODEL,
	effortByModel: {},
};

export function resolveDeviceState(
	persisted: Partial<CodexDeviceState> | null | undefined
): CodexDeviceState {
	const data = persisted || {};
	const provider: Provider = data.provider === "codex" ? "codex" : "openrouter";
	const codexModel = isSupportedCodexModel(data.codexModel)
		? String(data.codexModel)
		: DEFAULT_CODEX_MODEL;
	const effortByModel: Record<string, Effort> = {};
	const rawEfforts = data.effortByModel;
	if (rawEfforts && typeof rawEfforts === "object") {
		for (const [model, effort] of Object.entries(rawEfforts)) {
			if (isSupportedCodexModel(model) && isEffortSupported(model, effort as string)) {
				effortByModel[model] = effort as Effort;
			}
		}
	}
	const state: CodexDeviceState = {
		enabled: data.enabled === true,
		provider,
		codexModel,
		effortByModel,
	};
	if (data.lastSetup && typeof data.lastSetup === "object") {
		state.lastSetup = data.lastSetup;
	}
	return state;
}

/** Effort for a model, defaulting to Auto when nothing was chosen. */
export function effortForModel(state: CodexDeviceState, model: string): Effort {
	const effort = state.effortByModel[model];
	return isEffortSupported(model, effort) ? effort : "auto";
}

/**
 * Set the effort for one model without touching the others: switching models
 * keeps each model's own choice.
 */
export function setEffortForModel(
	state: CodexDeviceState,
	model: string,
	effort: Effort
): CodexDeviceState {
	if (!isSupportedCodexModel(model) || !isEffortSupported(model, effort)) {
		return state;
	}
	return {
		...state,
		effortByModel: { ...state.effortByModel, [model]: effort },
	};
}

export function setProvider(
	state: CodexDeviceState,
	provider: Provider
): CodexDeviceState {
	return { ...state, provider: provider === "codex" ? "codex" : "openrouter" };
}

export interface DeviceStateStore {
	readonly writable: boolean;
	get(): CodexDeviceState;
	set(next: CodexDeviceState): CodexDeviceState;
}

/** A storage that exists only in memory: mobile / no device storage. */
export function createMemoryStorage(): StorageLike {
	const values = new Map<string, string>();
	return {
		getItem: (key) => (values.has(key) ? values.get(key)! : null),
		setItem: (key, value) => {
			values.set(key, value);
		},
		removeItem: (key) => {
			values.delete(key);
		},
	};
}

/** Device-local storage (localStorage on Obsidian desktop). Never synced. */
export function defaultDeviceStorage(): StorageLike | null {
	try {
		const storage = (globalThis as any).localStorage as StorageLike | undefined;
		if (!storage || typeof storage.getItem !== "function") return null;
		return storage;
	} catch {
		return null;
	}
}

export function createDeviceStateStore(storage: StorageLike | null): DeviceStateStore {
	if (!storage) {
		// No device storage (mobile / non-desktop): defaults only, never writes.
		let state = resolveDeviceState(null);
		return {
			writable: false,
			get: () => state,
			set: () => state,
		};
	}
	let cached: CodexDeviceState | null = null;
	return {
		writable: true,
		get: () => {
			if (cached) return cached;
			try {
				const raw = storage.getItem(DEVICE_STATE_KEY);
				cached = resolveDeviceState(raw ? JSON.parse(raw) : null);
			} catch {
				cached = resolveDeviceState(null);
			}
			return cached;
		},
		set: (next) => {
			cached = resolveDeviceState(next);
			try {
				storage.setItem(DEVICE_STATE_KEY, JSON.stringify(cached));
			} catch {
				// Storage failure keeps the in-memory state; never falls back to synced settings.
			}
			return cached;
		},
	};
}
