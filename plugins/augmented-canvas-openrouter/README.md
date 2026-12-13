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
