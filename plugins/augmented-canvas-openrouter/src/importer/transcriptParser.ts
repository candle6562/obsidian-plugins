// Pure, dependency-free transcript parser and turn-boundary chunker for
// importing arbitrary AI conversations (ChatGPT, Claude, Codex, Pi, Markdown,
// JSON chat logs, or raw notes) into an Obsidian Canvas tree.

import { estimateTokens } from "../llm/tokenizer.ts";

export interface ParsedTurn {
	index: number; // 1-based turn index
	speaker: "user" | "assistant" | "system" | "unknown";
	speakerLabel: string;
	content: string;
}

export interface TranscriptChunk {
	chunkIndex: number;
	totalChunks: number;
	turns: ParsedTurn[];
	formatted: string;
	estimatedTokens: number;
}

const USER_LABELS = new Set([
	"user",
	"human",
	"you",
	"me",
	"student",
	"learner",
	"prompt",
	"q",
	"question",
]);

const ASSISTANT_LABELS = new Set([
	"assistant",
	"ai",
	"chatgpt",
	"claude",
	"codex",
	"gpt",
	"gemini",
	"tutor",
	"bot",
	"model",
	"a",
	"answer",
	"pi",
]);

const SYSTEM_LABELS = new Set(["system", "system prompt"]);

function classifySpeaker(rawLabel: string): ParsedTurn["speaker"] {
	const key = rawLabel.trim().toLowerCase().replace(/\s+/g, " ");
	if (USER_LABELS.has(key)) return "user";
	if (ASSISTANT_LABELS.has(key)) return "assistant";
	if (SYSTEM_LABELS.has(key)) return "system";
	if (/^(gpt|claude|gemini|deepseek|o1|o3|o4)/i.test(key)) return "assistant";
	return "unknown";
}

// Matches speaker headers such as:
//   User: hello
//   **Assistant:** ...
//   ## You
//   ### ChatGPT
//   > User: ...
const SPEAKER_LINE_RE =
	/^(?:>{1,2}\s*)?(?:#{1,4}\s+)?(?:\*\*|__)?(User|Human|You|Me|Student|Learner|Assistant|AI|ChatGPT|Claude|Codex|GPT(?:-[\w.]+)?|Gemini|DeepSeek|Tutor|Model|Pi|System(?:\s+Prompt)?)(?:\*\*|__)?\s*(?::\s*(.*)|$)/i;

/**
 * Parse a conversation dump (JSON message list, labelled transcript, or raw
 * unstructured paragraphs) into clean 1-based turns.
 */
export function parseTranscript(raw: string): ParsedTurn[] {
	const trimmed = String(raw || "").trim();
	if (!trimmed) return [];

	// 1) Try JSON array or `{ messages: [...] }` export.
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
		const fromJson = tryParseJsonTranscript(trimmed);
		if (fromJson && fromJson.length > 0) return fromJson;
	}

	// 2) Try speaker-prefixed / markdown-headed transcript.
	const lines = trimmed.split(/\r?\n/);
	const turns: ParsedTurn[] = [];
	let currentSpeaker: ParsedTurn["speaker"] | null = null;
	let currentLabel = "";
	let buffer: string[] = [];
	let matchedSpeakerLines = 0;

	const flush = () => {
		const content = buffer.join("\n").trim();
		if (content) {
			turns.push({
				index: turns.length + 1,
				speaker: currentSpeaker ?? "unknown",
				speakerLabel: currentLabel || "Note",
				content,
			});
		}
		buffer = [];
	};

	for (const line of lines) {
		const match = line.match(SPEAKER_LINE_RE);
		if (match) {
			matchedSpeakerLines += 1;
			if (currentSpeaker !== null || buffer.length > 0) {
				flush();
			}
			currentLabel = match[1].trim();
			currentSpeaker = classifySpeaker(currentLabel);
			const inlineText = (match[2] || "").trim();
			if (inlineText) buffer.push(inlineText);
		} else {
			buffer.push(line);
		}
	}
	flush();

	if (matchedSpeakerLines >= 1 && turns.length > 0) {
		return turns;
	}

	// 3) Unstructured fallback: split by double newlines into coherent segments.
	const paragraphs = trimmed
		.split(/\n{2,}/)
		.map((p) => p.trim())
		.filter(Boolean);

	return paragraphs.map((content, idx) => ({
		index: idx + 1,
		speaker: "unknown",
		speakerLabel: `Segment ${idx + 1}`,
		content,
	}));
}

function tryParseJsonTranscript(raw: string): ParsedTurn[] | null {
	try {
		const parsed = JSON.parse(raw);
		const arr = Array.isArray(parsed)
			? parsed
			: Array.isArray(parsed?.messages)
				? parsed.messages
				: null;
		if (!arr) return null;

		const turns: ParsedTurn[] = [];
		for (const item of arr) {
			if (!item || typeof item !== "object") continue;
			const roleRaw = String((item as any).role || (item as any).speaker || "").trim();
			const contentRaw =
				typeof (item as any).content === "string"
					? (item as any).content
					: typeof (item as any).text === "string"
						? (item as any).text
						: "";
			const content = contentRaw.trim();
			if (!content) continue;
			turns.push({
				index: turns.length + 1,
				speaker: roleRaw ? classifySpeaker(roleRaw) : "unknown",
				speakerLabel: roleRaw || "Turn",
				content,
			});
		}
		return turns;
	} catch {
		return null;
	}
}

export function formatTurnLine(turn: ParsedTurn): string {
	return `[Turn ${turn.index} | ${turn.speakerLabel}]\n${turn.content}`;
}

/**
 * Split a large transcript cleanly along turn boundaries so every chunk stays
 * well within the model's context budget. Oversized individual turns are safely
 * split into slices rather than dropped.
 */
export function chunkTranscript(
	turns: ParsedTurn[],
	maxCharsPerChunk = 18000
): TranscriptChunk[] {
	if (!turns.length) return [];
	const limit = Math.max(1000, maxCharsPerChunk);

	const rawChunks: ParsedTurn[][] = [];
	let current: ParsedTurn[] = [];
	let currentChars = 0;

	for (const turn of turns) {
		const formatted = formatTurnLine(turn);
		if (formatted.length > limit) {
			if (current.length > 0) {
				rawChunks.push(current);
				current = [];
				currentChars = 0;
			}
			// Split a single giant turn into bounded slices while keeping its index.
			const sliceSize = Math.max(500, limit - 80);
			for (let offset = 0; offset < turn.content.length; offset += sliceSize) {
				rawChunks.push([
					{
						...turn,
						content: turn.content.slice(offset, offset + sliceSize),
					},
				]);
			}
			continue;
		}

		if (current.length > 0 && currentChars + formatted.length + 2 > limit) {
			rawChunks.push(current);
			current = [];
			currentChars = 0;
		}
		current.push(turn);
		currentChars += formatted.length + 2;
	}

	if (current.length > 0) {
		rawChunks.push(current);
	}

	const totalChunks = rawChunks.length;
	return rawChunks.map((chunkTurns, idx) => {
		const formatted = chunkTurns.map(formatTurnLine).join("\n\n");
		return {
			chunkIndex: idx + 1,
			totalChunks,
			turns: chunkTurns,
			formatted,
			estimatedTokens: estimateTokens(formatted),
		};
	});
}
