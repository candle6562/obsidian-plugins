# obsidian-plugins

Private Obsidian plugin forks.

## Plugins

| Plugin | Path | Description |
|---|---|---|
| Augmented Canvas (OpenRouter) | `plugins/augmented-canvas-openrouter` | Fork of MetaCorp/obsidian-augmented-canvas 0.1.20 (MIT) with a native OpenRouter transport, preview-before-send, ZDR defaults and opt-in folder/vault context. |

## Tests

```bash
make test
```

Runs every suite explicitly (control, client, privacy, supply-chain,
isolated-build, ci-wiring). Each suite goes through `scripts/run-tests.mjs`,
which fails when a suite selects or executes zero tests, skips a test, or fails.
`scripts/check-ci-wiring.mjs` re-checks the hosted CI workflow, the release
workflow, the Makefile selection and the resolved local merge gate.

## Build

```bash
make build           # npm ci --ignore-scripts + esbuild into plugins/.../dist
make isolated-build  # pinned Node container, reproducible artifacts + SHA256SUMS
```

`make isolated-build` writes exactly `main.js`, `manifest.json`, `styles.css`
and `SHA256SUMS` to `dist/augmented-canvas-openrouter/`. Two clean builds of the
same source and lockfile are byte-identical.

## Local merge gate

`.software-factory.json` defines one named check, `plugin-tests`, running
`make test`, and assigns it to `flow.gates.merge`. The factory's local merge
gate therefore runs every suite before a merge, independently of hosted CI.

## Install

See the plugin README for the exact manual install and hash check. Nothing
outside `<Vault>/.obsidian/plugins/augmented-canvas-openrouter/` is written.
