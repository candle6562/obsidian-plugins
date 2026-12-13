import type { AugmentedCanvasSettings } from "./settings/AugmentedCanvasSettings.ts";
import { redactSecrets } from "./privacy/redact.ts";

let settings: AugmentedCanvasSettings | null = null;

export const initLogDebug = (settings2: AugmentedCanvasSettings) => {
	settings = settings2;
};

function redactValue(value: unknown): unknown {
	if (typeof value === "string") {
		return redactSecrets(value, [settings?.apiKey || ""]);
	}
	if (Array.isArray(value)) return value.map(redactValue);
	if (value && typeof value === "object") {
		if (value instanceof Error) return redactValue(value.message);
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = /key|token|secret|authorization/i.test(key)
				? "[redacted]"
				: redactValue(inner);
		}
		return out;
	}
	return value;
}

/** Debug logging is off by default and always redacts secrets. */
export const logDebug = (...params: unknown[]): void => {
	if (!settings?.debugLogging) return;
	console.log(...params.map(redactValue));
};
