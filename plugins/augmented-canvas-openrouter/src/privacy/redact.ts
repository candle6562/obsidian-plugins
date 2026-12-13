// Log and display redaction: never a full API key, never a full note body.

import type { ChatMessage } from "../llm/openrouterClient.ts";
import { redactErrorMessage } from "../llm/openrouterClient.ts";

export const MASKED_KEY = "••••••••";

/** Display form for a key: short prefix and last four characters, never the middle. */
export function maskApiKey(apiKey: string | undefined): string {
	const key = (apiKey || "").trim();
	if (!key) return "(not set)";
	if (key.length <= 8) return MASKED_KEY;
	return `${key.slice(0, 4)}${MASKED_KEY}${key.slice(-4)}`;
}

const SECRET_PATTERNS = [
	/sk-or-v1-[A-Za-z0-9_-]+/g,
	/sk-[A-Za-z0-9_-]{8,}/g,
	/ghp_[A-Za-z0-9]{20,}/g,
	/github_pat_[A-Za-z0-9_]{20,}/g,
];

/** Remove every secret-looking token from a string, including the live key. */
export function redactSecrets(text: string, secrets: string[] = []): string {
	let out = String(text ?? "");
	for (const secret of secrets) {
		if (secret && secret.length >= 8) {
			out = out.split(secret).join("[redacted-secret]");
		}
	}
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern, "[redacted-secret]");
	}
	return out;
}

const NOTE_PREVIEW_CHARS = 60;

export interface RedactedLogPayload {
	model: string;
	messages: { role: string; chars: number; preview: string }[];
	tokenCount: number;
}

/** A log-safe view of an outgoing payload: roles, lengths and a short preview only. */
export function redactLogPayload(
	messages: ChatMessage[],
	model: string,
	secrets: string[] = []
): RedactedLogPayload {
	return {
		model,
		messages: messages.map((message) => ({
			role: message.role,
			chars: message.content.length,
			preview:
				message.content.length <= NOTE_PREVIEW_CHARS
					? redactSecrets(message.content, secrets)
					: `${redactSecrets(
							message.content.slice(0, NOTE_PREVIEW_CHARS),
							secrets
					  )}…`,
		})),
		tokenCount: messages.reduce(
			(total, message) => total + Math.ceil(message.content.length / 4),
			0
		),
	};
}

/** A log-safe error string: sanitized and redacted. */
export function redactLogError(error: unknown, secrets: string[] = []): string {
	const text =
		error instanceof Error ? error.message : String(error ?? "unknown error");
	return redactSecrets(redactErrorMessage(text), secrets);
}
