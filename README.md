# obsidian-plugins

Obsidian plugin forks.

## Plugins

| Plugin | Path | Description |
|---|---|---|
| Augmented Canvas (OpenRouter) | `plugins/augmented-canvas-openrouter` | Fork of MetaCorp/obsidian-augmented-canvas 0.1.20 (MIT) with a native OpenRouter transport, preview-before-send, ZDR defaults and opt-in folder/vault context. |

## Tests

```bash
make test
```

Runs every suite explicitly (control, client, privacy, supply-chain,
isolated-build, ci-wiring, updates, socratic, importer, critic-and-cards). `make test-updates` runs the Mac signed
updater suite alone (mock GitHub transport, disposable Ed25519 keys). Each suite goes through `scripts/run-tests.mjs`,
which fails when a suite selects or executes zero tests, skips a test, or fails.
`scripts/check-ci-wiring.mjs` re-checks the hosted CI workflow, the release
workflow, the Makefile selection and the resolved local merge gate.

## Build

```bash
make build           # npm ci --ignore-scripts + esbuild into plugins/.../dist
make isolated-build  # pinned Node container, reproducible artifacts + SHA256SUMS
```

`make isolated-build` writes exactly `main.js`, `manifest.json`, `styles.css`
and `SHA256SUMS` to `dist/augmented-canvas-openrouter/`. Signed releases also
carry `SHA256SUMS.sig` from the release workflow. Two clean builds of the
same source and lockfile are byte-identical.

## Local merge gate

The release workflow signs `SHA256SUMS` with Ed25519 in a separate
`release-signing` job after tests and builds (`SHA256SUMS.sig`); see the plugin
README for key provisioning and Mac update/rollback usage. A real Mac
disposable-vault upgrade/restore proof is documented there separately from the
simulated test suites.

`.software-factory.json` defines one named check, `plugin-tests`, running
`make test`, and assigns it to `flow.gates.merge`. The factory's local merge
gate therefore runs every suite before a merge, independently of hosted CI.

## Install

See the plugin README for the exact manual install and hash check. Nothing
outside `<Vault>/.obsidian/plugins/augmented-canvas-openrouter/` is written.
