// Obsidian-facing settings module: types, defaults and helpers re-exported from
// the pure defaults module, so the plugin code keeps one import path.

export {
	DEFAULT_SETTINGS,
	resolveSettings,
} from "./defaults.ts";
export type {
	AugmentedCanvasSettings,
	MarginCriticMode,
	SystemPrompt,
} from "./defaults.ts";

import { MODEL_PRESETS } from "../llm/models.ts";

/** Preset model ids for the settings dropdown; the model field stays free-text. */
export function getModels(): string[] {
	return MODEL_PRESETS.map((preset) => preset.id);
}
