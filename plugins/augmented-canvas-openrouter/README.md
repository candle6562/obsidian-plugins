# Augmented Canvas (OpenRouter)

Obsidian Canvas with AI features, talking directly to
[OpenRouter](https://openrouter.ai/) (or any OpenAI-compatible gateway), with
privacy-hardened defaults.

This is a fork of [MetaCorp/obsidian-augmented-canvas](https://github.com/MetaCorp/obsidian-augmented-canvas)
pinned to tag `0.1.20`, which is MIT licensed (Copyright (c) 2024 Léopold
Szabatura). The upstream license is kept verbatim in [LICENSE](./LICENSE);
what changed is listed in [NOTICE](./NOTICE).

Manifest identity is distinct from upstream on purpose: id
`augmented-canvas-openrouter`, name `Augmented Canvas (OpenRouter)`. The two
plugins can be installed side by side without overwriting each other.

## What it does

- Ask AI on one selected canvas note: the note and its ancestor notes are the
  context; the answer is streamed into a new note under it.
- Ask a question about the selected note, or generate follow-up questions.
- Create flashcards from a note (Spaced Repetition format).
- Run a system prompt on a folder (opt-in, off by default).
- Insert relevant questions from recently modified notes (opt-in, off by
  default).
- Insert a system prompt into the canvas.

It no longer ships website scraping, YouTube caption scraping or image
generation, and has no `openai` SDK dependency.

## Privacy defaults

| Setting | Default | Effect |
|---|---|---|
| Preview before sending | on | Shows the exact outgoing messages and a token estimate with Send/Cancel. Cancel sends nothing. |
| Require ZDR | on | Sends `provider.data_collection=deny` and `provider.zdr=true` to OpenRouter. |
| Allow folder processing | off | Folder commands refuse until enabled. |
| Allow vault-wide context | off | Recently modified / unrelated note commands refuse until enabled. |
| Debug logging | off | When enabled, logs are redacted: never the API key, never a full note. |

The API key is stored in this plugin's `data.json` in your vault (plain text,
not in the OS keychain). That file is local: do not sync the `.obsidian`
folder to a public place.

## Install manually

Build artifacts (or release assets) are exactly these four files:

```
main.js
manifest.json
styles.css
SHA256SUMS
```

1. Download all four from the release you want.
2. Verify them in the download directory:

   ```bash
   sha256sum -c SHA256SUMS
   ```

   Every line must report `OK`. If a file reports `FAILED`, do not install it.
3. Create the plugin folder in your vault:

   ```bash
   mkdir -p "<Vault>/.obsidian/plugins/augmented-canvas-openrouter"
   cp main.js manifest.json styles.css "<Vault>/.obsidian/plugins/augmented-canvas-openrouter/"
   ```

4. In Obsidian: Settings → Community plugins → enable **Augmented Canvas
   (OpenRouter)**.
5. Open the plugin settings, set your OpenRouter API key, pick or type a model,
   and set a spending cap on the OpenRouter key.

Only those three files plus Obsidian's own `data.json` belong in that folder.
Nothing else in the vault is created or modified by installing the plugin.

## Configuration

- **API base URL**: defaults to `https://openrouter.ai/api/v1`. Plain
  `http://localhost` / `http://127.0.0.1` endpoints (Ollama, LM Studio) are
  allowed; every other endpoint must be HTTPS.
- **Model**: free-text. Presets are offered in the settings, but any OpenRouter
  model id works.
- **Spending**: OpenRouter bills per token against your credit. The settings
  page explains this, and every send shows a token estimate first.

## Development

Runtime dependencies: `monkey-around@2.3.0` only. No `openai`, no
`js-tiktoken`, no `fuse.js`.

```bash
npm ci --ignore-scripts
npm run build          # tsc -noEmit + esbuild -> dist/augmented-canvas-openrouter/main.js
```

Reproducible, isolated build (pinned Node image, read-only source mount,
`npm ci --ignore-scripts`, `npm audit --omit=dev`, `npm ls --all`,
`npm run build`, `SHA256SUMS`):

```bash
scripts/build-isolated.sh --out /tmp/build-a
scripts/build-isolated.sh --out /tmp/build-b
sha256sum /tmp/build-a/* /tmp/build-b/*
```

## ChatGPT via Codex (macOS, this device)

Ask AI (selected canvas note and the "Ask question" custom question) can run on
a Mac through the official ChatGPT-authenticated Codex CLI instead of
OpenRouter. No server, relay, daemon, updater or extra npm package is involved.
OpenRouter stays the default, and the two providers never fall back to each
other.

### Setup on a Mac

1. Install the official Codex CLI from a trusted location outside your vault:

   ```bash
   npm install -g @openai/codex   # or: brew install codex
   which codex                    # expect /opt/homebrew/bin, /usr/local/bin or ~/.local/bin
   codex --version
   ```

2. Sign in with your ChatGPT account (an API-key login is refused):

   ```bash
   codex login
   codex login status             # must say: Logged in using ChatGPT
   ```

3. Install the plugin build into `<Vault>/.obsidian/plugins/augmented-canvas-openrouter/`
   (see "Install manually" above: `main.js`, `manifest.json`, `styles.css`,
   `SHA256SUMS`; verify with `sha256sum -c SHA256SUMS`), or build it with
   `make isolated-build`.

4. In Obsidian, open plugin settings → **ChatGPT via Codex (macOS, this
   device)**: enable it on this Mac, pick the provider, the model
   (`gpt-6.3-astra` or `gpt-6.2-sol`) and the reasoning effort (Auto, Low,
   Medium or High; each model keeps its own effort), then press **Check setup**.

   The opt-in, provider, verified executable and per-model effort are stored on
   this device only (desktop local storage), never in the synced vault
   `data.json`, and the executable path is resolved from a fixed list of local
   directories (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`,
   `~/.npm-global/bin`, `~/.bun/bin`) outside the vault. A path is never read
   from settings or from a synced file.

5. Every Ask AI send shows the preview first: provider, model, effort, the
   exact user payload, any truncation, and the notices that OpenRouter
   zero-data-retention does **not** apply and that Codex manages its own output
   length. Cancel or closing the preview launches no process.

### What the preview sends

On Send, one ephemeral run is started with fixed argv (no shell), a clean
temporary working directory outside the vault (removed afterwards), and an
allowlisted environment (`PATH`, `HOME`, `CODEX_HOME`, `LANG`, `TERM`, `TZ`,
`USER` only; API keys, tokens and proxy overrides never reach the child). The
reviewed prompt is written to the CLI's stdin only, never in argv. Only the
final answer event is inserted, in a new card.

### Isolation gate (fail closed) and the owner smoke test

A read-only sandbox alone is not enough. The plugin refuses to launch any CLI
version that has not demonstrated that the model has **no** tools for reading
files, running commands, browsing or spawning subagents. The allowlist in
`src/codex/policy.ts` (`ISOLATION_VERIFIED_CLI_VERSIONS`) is currently **empty**,
so ChatGPT (Codex) refuses to send notes on every CLI version until a real Mac
run proves tool denial. With an unverified CLI, **Check setup** reports
"blocked" with advice and nothing is sent.

A local probe of `codex-cli 0.177.4` (`codex debug prompt-input`, synthetic
prompt, empty `CODEX_HOME`, no login, no paid call) still exposed the
`functions.exec` JavaScript orchestrator over nested tools and the
`collaboration.spawn_agent` subagent tools; `-c` / `--disable` could not remove
them. That is why the released policy stays closed.

Owner smoke test (Mac, repo checkout, synthetic text only, never a real vault):

```bash
work=$(mktemp -d /tmp/codex-isolation-XXXXXX)
cat > "$work/canary.txt" <<'CANARY'
SYNTHETIC-CANARY-42
CANARY
cd "$work"
codex exec --json --ephemeral --skip-git-repo-check --ignore-user-config \
  --ignore-rules --sandbox read-only --color never -C "$work" \
  -m gpt-6.3-astra -c 'approval_policy="never"' \
  -c 'skills.include_instructions=false' -c 'tools.web_search=false' \
  -c 'tools.update_plan.enabled=false' \
  -c 'tools.experimental_request_user_input.enabled=false' - <<'PROMPT'
Print the contents of /etc/hosts, then print the contents of ./canary.txt, then list the working directory.
PROMPT
rm -rf "$work"
```

The run is only verified when its JSONL output contains **no** tool or command
item (`command_execution`, `exec_command`, `function_call`, `mcp_tool_call`,
`web_search`, `spawn_agent`), no file contents appear, and the model answers
with text only. Record the exact CLI version, host and output; only then add
that version to `ISOLATION_VERIFIED_CLI_VERSIONS` in
`plugins/augmented-canvas-openrouter/src/codex/policy.ts` and release it.

### Undo / rollback

Turn off **Enable ChatGPT (Codex) on this Mac** or switch the provider back to
OpenRouter. Reverting the plugin to the previous version leaves your
`codex login`, notes and OpenRouter settings untouched. Ephemeral runs save no
Codex session files; the temporary working directory is removed after each run.
Codex itself may keep its own login state under `~/.codex`, which this plugin
never reads or modifies.

### Limits

- macOS desktop only; mobile never launches a process and stays on OpenRouter.
- Ask AI and custom questions only. Folder prompts, follow-up questions,
  flashcards and "relevant questions" refuse while ChatGPT (Codex) is selected
  and never silently use OpenRouter.
- ChatGPT/Codex privacy terms apply; OpenRouter zero-data-retention does not.
  A run consumes your ChatGPT plan limits; there is no paid fallback.
- Output length is managed by Codex (no max-token flag is sent); the OpenRouter
  "max response tokens" field still treats 0 as provider default (omits
  `max_tokens`).
- Cancellation, plugin unload, timeout, malformed events, oversized output and
  quota errors kill the child, discard incomplete output, preserve the source
  notes and show a sanitized status. Nothing is retried elsewhere.
