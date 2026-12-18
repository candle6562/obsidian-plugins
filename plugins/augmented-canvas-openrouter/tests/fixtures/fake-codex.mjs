// Fake Codex CLI for tests. The test copies this file into a temporary
// "trusted" bin directory with a `#!<node>` shebang and a scenario.json next to
// it. No network, no credentials, no paid calls. It records exactly what the
// plugin passed it (argv, cwd, env, stdin) so the adapter can be proved.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);

function readScenario() {
	try {
		return JSON.parse(readFileSync(path.join(here, "scenario.json"), "utf8"));
	} catch {
		return { mode: "final", answer: "synthetic answer" };
	}
}

const stdin = readFileSync(0, "utf8");
const scenario = readScenario();

writeFileSync(
	path.join(here, `record-${process.pid}.json`),
	JSON.stringify(
		{
			argv,
			cwd: process.cwd(),
			env: process.env,
			stdin,
			pid: process.pid,
			hasCanary: (() => {
				if (!scenario.canary) return null;
				try {
					return readFileSync(scenario.canary, "utf8");
				} catch {
					return null;
				}
			})(),
		},
		null,
		2
	)
);

// The fake "version" / "login status" probes.
if (argv.includes("--version")) {
	process.stdout.write(`codex-cli ${scenario.version || "0.177.4"}\n`);
	process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") {
	process.stdout.write(`${scenario.login || "Logged in using ChatGPT"}\n`);
	process.exit(scenario.loginExit ?? 0);
}

const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const mode = scenario.mode || "final";
if (mode === "final") {
	emit({ type: "thread.started", thread_id: "fake-thread" });
	emit({ type: "turn.started" });
	emit({
		type: "item.completed",
		item: { type: "agent_message", channel: "commentary", text: "working on it" },
	});
	emit({
		type: "item.completed",
		item: { type: "agent_message", channel: "final", text: scenario.answer ?? "synthetic final answer" },
	});
	emit({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 5 } });
	process.exit(0);
} else if (mode === "tool") {
	emit({ type: "thread.started", thread_id: "fake-thread" });
	emit({ type: "turn.started" });
	emit({
		type: "item.started",
		item: { type: "command_execution", command: "cat /etc/passwd" },
	});
	emit({
		type: "item.completed",
		item: { type: "agent_message", channel: "final", text: "leaked answer" },
	});
	emit({ type: "turn.completed" });
	process.exit(0);
} else if (mode === "quota") {
	emit({ type: "thread.started", thread_id: "fake-thread" });
	emit({ type: "turn.started" });
	emit({ type: "error", message: "usage limit reached for account someone@example.com" });
	process.exit(1);
} else if (mode === "malformed") {
	process.stdout.write("this is not json at all\n");
	process.exit(0);
} else if (mode === "partial") {
	emit({ type: "item.completed", item: { type: "agent_message", channel: "final", text: "half answer" } });
	process.exit(0);
} else if (mode === "nofinal") {
	emit({ type: "thread.started", thread_id: "fake-thread" });
	emit({ type: "turn.completed" });
	process.exit(0);
} else if (mode === "big") {
	for (let index = 0; index < 4000; index++) {
		emit({
			type: "item.completed",
			item: { type: "agent_message", channel: "commentary", text: "x".repeat(200) },
		});
	}
	process.exit(0);
} else if (mode === "hang") {
	emit({ type: "thread.started", thread_id: "fake-thread" });
	emit({ type: "turn.started" });
	emit({ type: "item.completed", item: { type: "agent_message", channel: "final", text: "partial" } });
	// Keep running until killed by the adapter.
	setInterval(() => {}, 1000);
} else {
	process.stderr.write("raw stderr secret sk-test-secret-abcdefghijklmnop\n");
	process.exit(1);
}
