import { App, Notice } from "obsidian";
import { AugmentedCanvasSettings } from "../../settings/AugmentedCanvasSettings";
import { getFilesContent } from "../../obsidian/fileUtil";
import { sendNonStreaming } from "../../llm/pluginApi.ts";
import { createCanvasGroup } from "../../utils";
import { evaluateContextRequest } from "../../privacy/guards.ts";

const RELEVANT_QUESTION_SYSTEM_PROMPT = `
There must be 6 questions.

You must respond in this JSON format: {
	"questions": The questions
}

You must respond in the language the user used.
`.trim();

export const handleAddRelevantQuestions = async (
	app: App,
	settings: AugmentedCanvasSettings
) => {
	// Reading recently modified vault files is vault-wide context: opt-in only.
	const decision = evaluateContextRequest("recent-files", {
		allowFolderProcessing: settings.allowFolderProcessing,
		allowVaultWideContext: settings.allowVaultWideContext,
	});
	if (!decision.allowed) {
		new Notice(decision.reason, 8000);
		return;
	}

	new Notice("Generating relevant questions...");

	const files = await app.vault.getMarkdownFiles();
	const sortedFiles = files.sort((a, b) => b.stat.mtime - a.stat.mtime);
	const actualFiles = sortedFiles.slice(
		0,
		settings.insertRelevantQuestionsFilesCount
	);

	const filesContent = await getFilesContent(app, actualFiles);

	const gptResponse = await sendNonStreaming(
		app,
		settings,
		[
			{
				role: "system",
				content: `
${settings.relevantQuestionsSystemPrompt}
${RELEVANT_QUESTION_SYSTEM_PROMPT}
`,
			},
			{
				role: "user",
				content: filesContent,
			},
		],
		{ isJSON: true }
	);

	await createCanvasGroup(app, "Questions", gptResponse.json.questions);

	new Notice("Generating relevant questions done successfully.");
};
