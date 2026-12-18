// Preview-before-send gate. Every send path shows the exact outgoing messages
// and a conservative token count first; cancelling the preview sends nothing.

import { estimateMessagesTokens } from "../llm/tokenizer.ts";
import { contextLimitForModel } from "../llm/models.ts";
import type { ChatMessage } from "../llm/openrouterClient.ts";

export interface SendPreview {
	model: string;
	messages: ChatMessage[];
	tokenCount: number;
	contextLimit: number;
	percentOfContext: number;
	chars: number;
	/** Set for the local Codex provider so the preview shows every control. */
	providerLabel?: string;
	effort?: string;
	truncated?: boolean;
	/** Extra privacy/limit notices, e.g. no OpenRouter ZDR, Codex manages output. */
	notices?: string[];
	/** Exact prompt written to the CLI's stdin. */
	prompt?: string;
}

export function buildPreview(
	messages: ChatMessage[],
	model: string,
	contextLimit?: number
): SendPreview {
	const limit = contextLimit ?? contextLimitForModel(model);
	const tokenCount = estimateMessagesTokens(messages);
	return {
		model,
		messages: messages.map((message) => ({
			role: message.role,
			content: message.content,
		})),
		tokenCount,
		contextLimit: limit,
		percentOfContext: limit > 0 ? Math.round((tokenCount / limit) * 100) : 0,
		chars: messages.reduce((total, m) => total + m.content.length, 0),
	};
}

export type ConfirmHandler = (preview: SendPreview) => Promise<boolean> | boolean;

export class PreviewGate {
	private pending: { preview: SendPreview; run: () => Promise<unknown> } | null =
		null;
	private confirm: ConfirmHandler;

	constructor(confirm: ConfirmHandler) {
		this.confirm = confirm;
	}

	/** Stage an outgoing request behind a preview, then execute it only on confirmation. */
	async send(
		messages: ChatMessage[],
		model: string,
		run: () => Promise<unknown>
	): Promise<{ sent: boolean; preview: SendPreview }> {
		const preview = buildPreview(messages, model);
		this.pending = { preview, run };
		let approved = false;
		try {
			approved = (await this.confirm(preview)) === true;
		} catch {
			approved = false;
		}
		if (!approved) {
			this.pending = null;
			return { sent: false, preview };
		}
		await run();
		this.pending = null;
		return { sent: true, preview };
	}

	/** Cancel the staged request; nothing is sent. */
	cancel(): boolean {
		const had = this.pending !== null;
		this.pending = null;
		return had;
	}

	get isPending(): boolean {
		return this.pending !== null;
	}
}
