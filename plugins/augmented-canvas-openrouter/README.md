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

- **Single AI dropdown (`sparkles`) on any Canvas card**: houses every AI workflow cleanly in one menu instead of crowding the card toolbar:
  - **Ask / Refine AI**: one unified interactive popup — enter a comment (or leave blank for the default succinct critique), click **Refine card** to rewrite immediately, edit the response directly, iterate follow-up rounds with Undo, then choose **Create as New Card** or **Replace Original Card** (with inline outgoing payload preview).
  - **Socratic Lite (3–5 Q popup check)**: runs a condensed single-topic comprehension check strictly on the selected card inside a popup (no 7-subskill tree clutter), then lets you **Update Original Card**, **Attach Summary Card**, **Attach Full Q&A Card**, or close cleanly.
  - **Full Socratic Tutor**, **Margin Critic check**, **AI follow-up questions**, **Create flashcards**, and **Quick Guide**.
- Ask a question about the selected note, or generate follow-up questions.
- Create flashcards from a note (Spaced Repetition format).
- Run a system prompt on a folder (opt-in, off by default).
- Insert relevant questions from recently modified notes (opt-in, off by
  default).
- Insert a system prompt into the canvas.
- **Socratic Tutor (live Canvas skill tree)**: diagnostic placement → 0–5 Mastery Heatmap subskill branches, always-visible card action buttons, top-right status badges, Red Misconception side-nodes, non-Socratic Tangent Forks, converging Boss Node final assessment, 1-click Distill Branch → Permanent Vault Note, and CLI-compatible `save state` / `resume from:`.
- **Conversation-to-Canvas-Tree Importer**: paste any transcript (ChatGPT, Claude, Codex, Pi, Markdown, or JSON) or pick one vault `.md` note to auto-generate a non-overlapping Topic Tree or live-resumable Socratic Skill Tree.
- **Live Margin Critic (opt-in card trigger)**: off by default; when enabled for a canvas, reviews finished cards after blur + debounce, stays silent (`✓ Checked · Silent`) on solid notes, and spawns a right-side commentary card when it disagrees or spots a deeper angle.
- **Quick Guide**: click **`? Guide`** in the top-right of any Canvas (or **Settings → Open Quick Guide**, or Command Palette → `Open Quick Guide`).

It no longer ships website scraping, YouTube caption scraping or image
generation, and has no `openai` SDK dependency.

## Quick Guide: Socratic Tutor, Importer & Live Margin Critic

### Socratic Tutor (Canvas Skill Tree)

1. Open a Canvas and run **Command Palette → `Socratic Tutor: Start or resume session`** (or click the graduation-cap icon on any card).
2. Answer 3–5 diagnostic questions one at a time using the bottom **`Reply`** and **`Evaluate`** buttons on each card.
3. After placement, the **Skill Map hub card** renders your 0–5 mastery bars (`████░░░░░░`) and fans out color-coded subskill branches beneath it:
   - `0` neutral (unaware) · `1` red · `2` orange · `3` yellow · `4` cyan (independent) · `5` green (mastery)
4. Use the always-visible bottom buttons directly on cards:
   - **Tutor cards**: `Reply`, `Just tell me` (one-turn override without unearned level-up), `↗ Tangent` (dashed-blue non-Socratic side exploration).
   - **Answer cards**: `Evaluate`, `Harder`, `Easier`.
   - **Red Misconception cards** (auto-forked on errors): `↻ Re-test` or `Resolved`.
   - **Subskill branch cards**: `Continue branch` or `↗ Distill → Note` (synthesizes the branch into a permanent Markdown note in your configured folder).
   - **Skill Map hub**: `★ Final Exam` (unlocks once all subskills reach target mastery, spawning the converging Boss Node), `! Drill Misconceptions`, `↻ Spaced Review`, and `Save State` (interoperable with CLI `socratic-tutor`).

### Import Conversation → Canvas Tree

1. Open a Canvas and run **Command Palette → `Import conversation to Canvas tree`**.
2. Paste a raw transcript or choose one Markdown note from your vault.
3. Pick **Topic & Branch Tree** (themes, insights, decisions, open questions) or **Socratic Skill Tree (resumable 0–5 mastery)**. Large conversations are automatically chunked along turn boundaries and laid out without overlapping cards.

### Live Margin Critic (Opt-In Card Trigger)

- **Off by default** everywhere for privacy and token control.
- Toggle per canvas with **Command Palette → `Margin Critic: Toggle live commentary on this canvas`** (or click the floating `● Margin Critic: ON` pill to pause), or enable globally in Settings.
- Configure **Intervention mode** (`Disagree only`, `Disagree or deepen`, or `Always comment`), **Debounce (ms)**, **Minimum note length**, **Fast model override**, **Silent badge**, and **Preview bypass** in Settings → **Live Margin Critic**.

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

## Updates on macOS

macOS can check for, install and roll back signed public releases without BRAT
or a GitHub login. Nothing runs in the background: the updater only acts when
you click **Check for updates** in the plugin settings.

- **Check for updates** queries the fixed public GitHub Releases API
  (`api.github.com/repos/candle6562/obsidian-plugins`), metadata only, with no
  credentials and no CLI. It shows the installed and newer stable version and
  the release notes, marked as unverified and rendered as escaped plain text
  (no HTML, no remote images).
- **Install vX.Y.Z** pins the reviewed release ID and asset IDs, re-checks them,
  downloads `main.js`, `manifest.json`, `styles.css`, `SHA256SUMS` and
  `SHA256SUMS.sig` with size and time limits, and verifies the Ed25519
  signature, exact hashes, plugin id, tag/version, downgrade and
  `minAppVersion` **before** touching any installed file.
- **Cancel** (or GitHub being unavailable / rate limited, or no newer stable
  release) changes nothing and the settings page explains the outcome.
- **Restore backup** is offline and restores the previous three files without
  touching `data.json` or your notes.

Only `main.js`, `manifest.json` and `styles.css` are ever replaced. `data.json`
and vault notes are preserved.

### Manual bootstrap

The first updater build must be installed by hand (download the three install
files plus `SHA256SUMS` and `SHA256SUMS.sig` from the release page):

1. Download `main.js`, `manifest.json`, `styles.css`, `SHA256SUMS` and
   `SHA256SUMS.sig`.
2. Verify `sha256sum -c SHA256SUMS` in the download folder.
3. Copy those three files into
   `<Vault>/.obsidian/plugins/augmented-canvas-openrouter/`.
4. Restart Obsidian and open Settings → Augmented Canvas (OpenRouter) →
   **Updates (macOS)**.

### Key provisioning (release owner)

- The Ed25519 signing key is held as `RELEASE_SIGNING_KEY` in the protected
  GitHub environment `release-signing`; its public key is pinned in
  `src/updates/verify.ts` as `PINNED_UPDATE_PUBLIC_KEY_PEM`. Never commit or
  print the private key.
- The release workflow runs tests and the isolated build first, then a separate
  `release-signing` job signs `SHA256SUMS` into `SHA256SUMS.sig` using built-in
  Node crypto. The private key never reaches builds, dependency installation or
  pull requests. Tests use disposable keys only.

### Restart and Sync precautions

- After Install or Restore, restart Obsidian to activate the change.
- Backups and the recovery journal live outside the vault and outside Sync
  (`~/Library/Application Support/augmented-canvas-openrouter-updates/...` on
  macOS).
- Pause Obsidian Sync (or any file sync) while installing or restoring. Sync is
  not transactional and may propagate the three replaced files; it never holds
  `data.json`.
- The updater refuses symlinked plugin folders/files, concurrent installs and
  files that changed on disk since backup.

### Recovery

- **Restore backup** in the settings tab restores the latest local backup
  offline.
- If a write fails midway the updater restores the prior three files
  automatically. If restoration is blocked, the message prints the backup
  folder and manual steps: copy `main.js`, `manifest.json` and `styles.css`
  from `<backup>/prior/` into the plugin folder, leave `data.json` alone, and
  restart Obsidian.

### Real Mac proof (separate from simulated tests)

The automated suites use disposable Ed25519 keys, a mock GitHub transport and
simulated faults. After changing updater code, prove it on a real Mac with a
disposable vault:

1. Create a throwaway vault, install the current release manually, and add a
   test note and API settings.
2. Publish a signed test tag (or point a disposable key at a test release),
   click **Check for updates**, review notes, click **Install**.
3. Confirm only `main.js`, `manifest.json` and `styles.css` changed,
   `data.json` and the note are untouched, and the backup exists outside the
   vault; restart Obsidian and confirm the new version is active.
4. Click **Restore backup**, restart, and confirm the previous version is back.
5. Record the vault path, commit SHA, release tag and observed versions in the
   PR evidence; do not rely on the simulated suites for the real-vault step.
