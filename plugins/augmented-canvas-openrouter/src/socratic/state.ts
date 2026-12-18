// Pure Socratic Tutor session state, 0-5 skill map renderer, color heatmap,
// and portable save-state / resume-from serializer matching Jane Street's
// socratic-tutor/SKILL.md.

export type MasteryLevel = 0 | 1 | 2 | 3 | 4 | 5;

export type TutorPhase =
	| "diagnostic"
	| "teaching"
	| "final-assessment"
	| "completed";

export type DifficultyMode = "easier" | "normal" | "harder";

export interface SubskillState {
	id: string;
	name: string;
	level: MasteryLevel;
	checksPassed: number;
	misconceptions: string[];
	notes?: string;
	branchNodeId?: string;
}

export interface SocraticSessionState {
	version: 1;
	topic: string;
	targetLevel: 4 | 5;
	phase: TutorPhase;
	diagnosticCount: number;
	currentSubskillId: string | null;
	difficulty: DifficultyMode;
	turnCount: number;
	subskills: SubskillState[];
	misconceptions: string[];
	coveredSummary: string[];
}

export const SOCRATIC_HUB_MARKER = "<!-- socratic-tutor-state:v1";
export const SOCRATIC_HUB_END = "-->";
export const SOCRATIC_HUB_TITLE = "## Socratic Tutor";

const LEVEL_LABELS: Record<MasteryLevel, string> = {
	0: "unaware",
	1: "heard of it",
	2: "can follow along",
	3: "can do with help",
	4: "independent",
	5: "mastery",
};

/**
 * Obsidian Canvas preset colors mapped to 0-5 mastery heatmap:
 * 0 = neutral (undefined), 1 = red, 2 = orange, 3 = yellow, 4 = cyan, 5 = green.
 */
export function masteryToCanvasColor(level: MasteryLevel): string | undefined {
	switch (level) {
		case 0:
			return undefined;
		case 1:
			return "1";
		case 2:
			return "2";
		case 3:
			return "3";
		case 4:
			return "5";
		case 5:
			return "4";
	}
}

export function clampMasteryLevel(value: unknown): MasteryLevel {
	const num = Number(value);
	if (!Number.isFinite(num)) return 0;
	const rounded = Math.round(num);
	if (rounded <= 0) return 0;
	if (rounded >= 5) return 5;
	return rounded as MasteryLevel;
}

export function slugifySubskillId(name: string, index: number): string {
	const base = String(name || "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	return base || `subskill-${index + 1}`;
}

export function createInitialSessionState(
	topic: string,
	targetLevel: 4 | 5 = 4
): SocraticSessionState {
	return {
		version: 1,
		topic: topic.trim() || "Untitled topic",
		targetLevel: targetLevel === 5 ? 5 : 4,
		phase: "diagnostic",
		diagnosticCount: 0,
		currentSubskillId: null,
		difficulty: "normal",
		turnCount: 0,
		subskills: [],
		misconceptions: [],
		coveredSummary: [],
	};
}

export function computeOverallProgress(state: SocraticSessionState): number {
	if (!state.subskills.length) return 0;
	const sum = state.subskills.reduce((acc, s) => acc + s.level, 0);
	const max = state.subskills.length * 5;
	return Math.round((sum / max) * 100);
}

export function isReadyForFinalAssessment(state: SocraticSessionState): boolean {
	if (!state.subskills.length) return false;
	return state.subskills.every((s) => s.level >= state.targetLevel);
}

/**
 * Render an ASCII bar of 10 block characters (U+2588 / U+2591),
 * matching Jane Street's socratic-tutor/SKILL.md.
 */
export function renderBar(filledFraction: number, width = 10): string {
	const clamped = Math.max(0, Math.min(1, filledFraction));
	const filled = Math.round(clamped * width);
	return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

export function renderSkillMap(state: SocraticSessionState): string {
	const overall = computeOverallProgress(state);
	const overallBar = renderBar(overall / 100, 10);
	const headerLeft = `Topic: ${state.topic}`;
	const headerRight = `overall: ${overallBar} ${overall}%`;
	const rule = "-".repeat(65);

	const lines: string[] = [
		`${headerLeft.padEnd(Math.max(headerLeft.length + 2, 40))}${headerRight}`,
		rule,
	];

	if (state.subskills.length === 0) {
		lines.push("(Diagnostic in progress — skill map will appear after placement)");
	} else {
		const nameWidth = Math.min(
			28,
			Math.max(16, ...state.subskills.map((s) => s.name.length))
		);
		for (const sub of state.subskills) {
			const label =
				sub.name.length > nameWidth
					? `${sub.name.slice(0, nameWidth - 1)}…`
					: sub.name.padEnd(nameWidth);
			const bar = renderBar(sub.level / 5, 10);
			let marker = "";
			if (state.currentSubskillId === sub.id && state.phase === "teaching") {
				marker = "  <- current focus";
			} else if (sub.level >= 5) {
				marker = "  * mastery";
			} else if (sub.level >= 4) {
				marker = "  * independent";
			}
			lines.push(`${label}  [${bar}]  ${sub.level}/5${marker}`);
		}
	}

	lines.push(rule);
	lines.push(
		"0 unaware · 1 heard of it · 2 follow · 3 with help · 4 independent · 5 mastery"
	);
	return lines.join("\n");
}

export function formatSkillMapCard(state: SocraticSessionState): string {
	const phaseLabel =
		state.phase === "diagnostic"
			? `Diagnostic (${state.diagnosticCount} asked)`
			: state.phase === "teaching"
				? `Active teaching · target ${state.targetLevel}/5 · difficulty: ${state.difficulty}`
				: state.phase === "final-assessment"
					? "Final mixed assessment"
					: "Completed";

	const lines: string[] = [
		`${SOCRATIC_HUB_TITLE}: ${state.topic}`,
		"",
		`**Phase:** ${phaseLabel}`,
		"",
		"```text",
		renderSkillMap(state),
		"```",
	];

	if (state.misconceptions.length > 0) {
		lines.push("", "**Open misconceptions to re-test:**");
		for (const item of state.misconceptions.slice(-6)) {
			lines.push(`- ${item}`);
		}
	}

	lines.push(
		"",
		`${SOCRATIC_HUB_MARKER}\n${JSON.stringify(state)}\n${SOCRATIC_HUB_END}`
	);
	return lines.join("\n");
}

export function formatSubskillCard(
	subskill: SubskillState,
	isFocus: boolean,
	targetLevel: 4 | 5 = 4
): string {
	const bar = renderBar(subskill.level / 5, 10);
	const focusBadge = isFocus ? " · **Current focus**" : "";
	const lines: string[] = [
		`### ${subskill.name}`,
		"",
		`\`[${bar}]\` **${subskill.level}/5** (${LEVEL_LABELS[subskill.level]} · target ${targetLevel}/5)${focusBadge}`,
	];
	if (subskill.notes?.trim()) {
		lines.push("", subskill.notes.trim());
	}
	if (subskill.misconceptions.length > 0) {
		lines.push("", "**Watch out for:**");
		for (const m of subskill.misconceptions.slice(-4)) {
			lines.push(`- ${m}`);
		}
	}
	return lines.join("\n");
}

export function isSocraticHubText(text: string): boolean {
	return String(text || "").includes(SOCRATIC_HUB_MARKER);
}

export function parseSkillMapCard(text: string): SocraticSessionState | null {
	const raw = String(text || "");
	const start = raw.indexOf(SOCRATIC_HUB_MARKER);
	if (start < 0) return null;
	const jsonStart = start + SOCRATIC_HUB_MARKER.length;
	const end = raw.indexOf(SOCRATIC_HUB_END, jsonStart);
	if (end < 0) return null;
	const body = raw.slice(jsonStart, end).trim();
	try {
		return normalizeSessionState(JSON.parse(body));
	} catch {
		return null;
	}
}

export function normalizeSessionState(input: unknown): SocraticSessionState | null {
	if (!input || typeof input !== "object") return null;
	const obj = input as Record<string, unknown>;
	if (typeof obj.topic !== "string" || !obj.topic.trim()) return null;

	const validPhases: TutorPhase[] = [
		"diagnostic",
		"teaching",
		"final-assessment",
		"completed",
	];
	const phase: TutorPhase = validPhases.includes(obj.phase as TutorPhase)
		? (obj.phase as TutorPhase)
		: "diagnostic";

	const validDiff: DifficultyMode[] = ["easier", "normal", "harder"];
	const difficulty: DifficultyMode = validDiff.includes(
		obj.difficulty as DifficultyMode
	)
		? (obj.difficulty as DifficultyMode)
		: "normal";

	const rawSubskills = Array.isArray(obj.subskills) ? obj.subskills : [];
	const seenIds = new Set<string>();
	const subskills: SubskillState[] = [];
	for (let i = 0; i < rawSubskills.length; i++) {
		const s = rawSubskills[i] as Record<string, unknown>;
		if (!s || typeof s.name !== "string" || !s.name.trim()) continue;
		let id =
			typeof s.id === "string" && s.id.trim()
				? s.id.trim()
				: slugifySubskillId(s.name, i);
		while (seenIds.has(id)) id = `${id}-${i + 1}`;
		seenIds.add(id);

		const entry: SubskillState = {
			id,
			name: s.name.trim(),
			level: clampMasteryLevel(s.level),
			checksPassed: Math.max(0, Math.floor(Number(s.checksPassed) || 0)),
			misconceptions: Array.isArray(s.misconceptions)
				? s.misconceptions
						.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
						.map((m) => m.trim())
				: [],
		};
		if (typeof s.notes === "string" && s.notes.trim()) {
			entry.notes = s.notes.trim();
		}
		if (typeof s.branchNodeId === "string" && s.branchNodeId.trim()) {
			entry.branchNodeId = s.branchNodeId.trim();
		}
		subskills.push(entry);
	}

	const currentSubskillId =
		typeof obj.currentSubskillId === "string" &&
		subskills.some((s) => s.id === obj.currentSubskillId)
			? obj.currentSubskillId
			: subskills[0]?.id ?? null;

	return {
		version: 1,
		topic: obj.topic.trim(),
		targetLevel: Number(obj.targetLevel) === 5 ? 5 : 4,
		phase,
		diagnosticCount: Math.max(0, Math.floor(Number(obj.diagnosticCount) || 0)),
		currentSubskillId,
		difficulty,
		turnCount: Math.max(0, Math.floor(Number(obj.turnCount) || 0)),
		subskills,
		misconceptions: Array.isArray(obj.misconceptions)
			? obj.misconceptions
					.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
					.map((m) => m.trim())
			: [],
		coveredSummary: Array.isArray(obj.coveredSummary)
			? obj.coveredSummary
					.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
					.map((c) => c.trim())
			: [],
	};
}

/**
 * Emit a portable `resume from:` block compatible with Jane Street's socratic-tutor
 * `save state` / `resume from:` workflow across CLI and Obsidian Canvas.
 */
export function formatSaveStateBlock(state: SocraticSessionState): string {
	const exportPayload = {
		version: state.version,
		topic: state.topic,
		targetLevel: state.targetLevel,
		phase: state.phase,
		diagnosticCount: state.diagnosticCount,
		currentSubskillId: state.currentSubskillId,
		difficulty: state.difficulty,
		turnCount: state.turnCount,
		subskills: state.subskills.map(({ branchNodeId: _ignored, ...rest }) => rest),
		misconceptions: state.misconceptions,
		coveredSummary: state.coveredSummary,
	};

	const lines = [
		"resume from:",
		`Topic: ${state.topic} (target ${state.targetLevel}/5, phase: ${state.phase})`,
		"```text",
		renderSkillMap(state),
		"```",
		"```json",
		JSON.stringify(exportPayload, null, 2),
		"```",
	];
	return lines.join("\n");
}

/**
 * Parse a `save state` / `resume from:` block (either our JSON block or a
 * plain-text ASCII skill map pasted from a CLI socratic-tutor session).
 */
export function parseSaveStateBlock(raw: string): SocraticSessionState | null {
	const text = String(raw || "").trim();
	if (!text) return null;

	// 1) Try embedded hub marker first.
	const fromHub = parseSkillMapCard(text);
	if (fromHub) return fromHub;

	// 2) Try fenced ```json ... ``` block.
	const fenced = text.match(/```json\s*([\s\S]*?)```/i);
	if (fenced) {
		try {
			const parsed = normalizeSessionState(JSON.parse(fenced[1].trim()));
			if (parsed) return parsed;
		} catch {
			// Fall through to raw JSON / ASCII parsing.
		}
	}

	// 3) Try raw JSON object.
	const braceStart = text.indexOf("{");
	const braceEnd = text.lastIndexOf("}");
	if (braceStart >= 0 && braceEnd > braceStart) {
		try {
			const parsed = normalizeSessionState(
				JSON.parse(text.slice(braceStart, braceEnd + 1))
			);
			if (parsed) return parsed;
		} catch {
			// Fall through to plain ASCII skill map parser.
		}
	}

	// 4) Fallback: parse plain ASCII skill map from Jane Street CLI `save state`.
	const topicMatch = text.match(/^Topic:\s*(.+?)(?:\s{2,}overall:|\s*\(target|\s*$)/im);
	const topic = topicMatch?.[1]?.trim();
	const subskills: SubskillState[] = [];
	let currentSubskillId: string | null = null;
	const rowRegex = /^([^\n\[]+?)\s+\[[\u2588\u2591#.\-=\s]+\]\s+(\d)\/5(.*)$/gm;
	let match: RegExpExecArray | null;
	while ((match = rowRegex.exec(text)) !== null) {
		const name = match[1].trim();
		if (!name || /overall/i.test(name)) continue;
		const id = slugifySubskillId(name, subskills.length);
		const level = clampMasteryLevel(match[2]);
		if (/current focus/i.test(match[3] || "")) {
			currentSubskillId = id;
		}
		subskills.push({
			id,
			name,
			level,
			checksPassed: level >= 4 ? 2 : 0,
			misconceptions: [],
		});
	}

	if (!topic && subskills.length === 0) return null;

	return {
		version: 1,
		topic: topic || "Resumed Socratic Session",
		targetLevel: /5\/5/.test(text) && /full mastery|target\s*5/i.test(text) ? 5 : 4,
		phase: subskills.length > 0 ? "teaching" : "diagnostic",
		diagnosticCount: subskills.length > 0 ? 3 : 0,
		currentSubskillId: currentSubskillId ?? subskills[0]?.id ?? null,
		difficulty: "normal",
		turnCount: 0,
		subskills,
		misconceptions: [],
		coveredSummary: [],
	};
}
