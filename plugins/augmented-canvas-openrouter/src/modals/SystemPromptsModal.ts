import { SuggestModal, App } from "obsidian";
import {
	AugmentedCanvasSettings,
	SystemPrompt,
} from "../settings/AugmentedCanvasSettings";
import { searchPrompts } from "../search/nativeSearch.ts";

/**
 * A searchable modal that lets the user pick a system prompt.
 * Search is native (substring + token matching), no fuse.js.
 */
export default class SystemPromptsModal extends SuggestModal<SystemPrompt> {
	settings: AugmentedCanvasSettings;
	onChoose: (systemPrompt: SystemPrompt) => void;
	private allPrompts: SystemPrompt[];

	constructor(
		app: App,
		settings: AugmentedCanvasSettings,
		onChoose: (systemPrompt: SystemPrompt) => void
	) {
		super(app);
		this.settings = settings;
		this.onChoose = onChoose;
		this.allPrompts = [
			...this.settings.userSystemPrompts,
			...this.settings.systemPrompts,
		].filter((systemPrompt: SystemPrompt) => !!systemPrompt.act);
		this.setPlaceholder("Search system prompts");
	}

	getSuggestions(query: string): SystemPrompt[] {
		return searchPrompts(this.allPrompts, query);
	}

	renderSuggestion(systemPrompt: SystemPrompt, el: HTMLElement) {
		el.createEl("div", { text: systemPrompt.act });
		el.createEl("small", {
			text: systemPrompt.prompt.slice(0, 120),
		});
	}

	onChooseSuggestion(systemPrompt: SystemPrompt) {
		this.onChoose(systemPrompt);
	}
}
