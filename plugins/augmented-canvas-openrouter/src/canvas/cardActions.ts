// Pure resolver for always-visible bottom action buttons on Canvas cards.
// Respects user feature toggles so disabled features disappear cleanly.

import type { AugmentedCanvasSettings } from "../settings/defaults.ts";

export type CardActionId =
	| "reply"
	| "evaluate"
	| "just-tell-me"
	| "harder"
	| "easier"
	| "spaced-review"
	| "explore-tangent"
	| "tangent-ask"
	| "drill-misconceptions"
	| "retest-misconception"
	| "resolve-misconception"
	| "unlock-boss"
	| "distill-branch"
	| "copy-state"
	| "critic-probe"
	| "critic-explain"
	| "critic-dismiss";

export type CardActionVariant = "default" | "accent" | "blue" | "danger" | "ok";

export interface CardActionSpec {
	id: CardActionId;
	label: string;
	variant?: CardActionVariant;
	title?: string;
}

export type CardActionSettings = Pick<
	AugmentedCanvasSettings,
	| "showCardActionButtons"
	| "socraticMisconceptionNodes"
	| "socraticTangentFork"
	| "socraticBossNode"
	| "socraticDistillToNote"
>;

export interface CardRoleMeta {
	socratic_role?: string;
	socratic_has_misconceptions?: boolean;
	socratic_ready_for_boss?: boolean;
	socratic_misconception_resolved?: boolean;
	ac_critic_role?: string;
	ac_tangent_role?: string;
}

export function actionsForCard(
	meta: CardRoleMeta | null | undefined,
	settings: CardActionSettings
): CardActionSpec[] {
	if (!settings.showCardActionButtons || !meta) return [];

	// Live Margin Critic commentary card
	if (meta.ac_critic_role === "commentary") {
		return [
			{
				id: "critic-probe",
				label: "★ Probe Socratically",
				variant: "accent",
				title: "Turn this critique into a Socratic question branch",
			},
			{
				id: "critic-explain",
				label: "Explain why",
				variant: "default",
				title: "Get a concise direct explanation / counterexample",
			},
			{
				id: "critic-dismiss",
				label: "Dismiss",
				variant: "default",
				title: "Remove this margin note",
			},
		];
	}

	// Non-Socratic Tangent Fork ("Rabbit Hole") card
	if (meta.ac_tangent_role === "question" || meta.ac_tangent_role === "answer") {
		if (!settings.socraticTangentFork) return [];
		return [
			{
				id: "tangent-ask",
				label:
					meta.ac_tangent_role === "question"
						? "Ask directly"
						: "Follow up tangent",
				variant: "blue",
				title: "Normal non-Socratic answer (does not affect mastery)",
			},
		];
	}

	switch (meta.socratic_role) {
		case "hub": {
			const out: CardActionSpec[] = [];
			if (settings.socraticBossNode && meta.socratic_ready_for_boss) {
				out.push({
					id: "unlock-boss",
					label: "★ Final Exam",
					variant: "accent",
					title: "Spawn the converging Final Assessment Boss Node",
				});
			}
			if (
				settings.socraticMisconceptionNodes &&
				meta.socratic_has_misconceptions
			) {
				out.push({
					id: "drill-misconceptions",
					label: "! Drill Misconceptions",
					variant: "danger",
					title: "Run targeted spaced review on open misconceptions",
				});
			}
			out.push({
				id: "spaced-review",
				label: "↻ Spaced Review",
				variant: "default",
				title: "Ask an unprompted recall question from an earlier subskill",
			});
			out.push({
				id: "copy-state",
				label: "Save State",
				variant: "default",
				title: "Copy CLI-compatible resume state block",
			});
			return out;
		}

		case "subskill": {
			const out: CardActionSpec[] = [
				{
					id: "evaluate",
					label: "Continue branch",
					variant: "accent",
					title: "Ask the next Socratic question for this subskill",
				},
			];
			if (settings.socraticDistillToNote) {
				out.push({
					id: "distill-branch",
					label: "↗ Distill → Note",
					variant: "ok",
					title: "Synthesize this branch into a permanent Markdown vault note",
				});
			}
			return out;
		}

		case "tutor-turn":
		case "boss-turn": {
			const out: CardActionSpec[] = [
				{
					id: "reply",
					label: "Reply",
					variant: "accent",
					title: "Spawn a linked answer card below and focus it",
				},
				{
					id: "just-tell-me",
					label: "Just tell me",
					variant: "default",
					title: "Override Socratic mode once for a concise explanation",
				},
			];
			if (settings.socraticTangentFork && meta.socratic_role === "tutor-turn") {
				out.push({
					id: "explore-tangent",
					label: "↗ Tangent",
					variant: "blue",
					title: "Fork a non-Socratic side exploration without affecting mastery",
				});
			}
			return out;
		}

		case "user-answer":
			return [
				{
					id: "evaluate",
					label: "Evaluate",
					variant: "accent",
					title: "Submit your answer to the Socratic Tutor",
				},
				{
					id: "harder",
					label: "Harder",
					variant: "default",
					title: "Evaluate and escalate difficulty",
				},
				{
					id: "easier",
					label: "Easier",
					variant: "default",
					title: "Evaluate and break down into a simpler step",
				},
			];

		case "misconception": {
			if (meta.socratic_misconception_resolved) return [];
			return [
				{
					id: "retest-misconception",
					label: "↻ Re-test",
					variant: "danger",
					title: "Probe this exact misconception in spaced review",
				},
				{
					id: "resolve-misconception",
					label: "Resolved",
					variant: "ok",
					title: "Mark this misconception resolved",
				},
			];
		}

		case "imported-turn":
			return [
				{
					id: "evaluate",
					label: "Resume Socratic",
					variant: "accent",
					title: "Continue live Socratic tutoring from this card",
				},
			];

		default:
			return [];
	}
}
