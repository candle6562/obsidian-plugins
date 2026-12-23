SHELL := /bin/bash
PLUGIN := plugins/augmented-canvas-openrouter
RUN := node scripts/run-tests.mjs

.PHONY: test test-control test-client test-privacy test-supply-chain test-isolated-build test-ci-wiring test-updates test-socratic test-importer test-critic-and-cards build isolated-build clean

# Every added suite is selected explicitly; scripts/run-tests.mjs fails on zero
# executed tests, skips or failures.
test: test-control test-client test-privacy test-supply-chain test-isolated-build test-ci-wiring test-updates test-socratic test-importer test-critic-and-cards

test-control:
	$(RUN) --min 8 $(PLUGIN)/tests/control.test.ts

test-client:
	$(RUN) --min 11 $(PLUGIN)/tests/client.test.ts

test-privacy:
	$(RUN) --min 10 $(PLUGIN)/tests/privacy.test.ts

test-supply-chain:
	$(RUN) --min 9 $(PLUGIN)/tests/supply-chain.test.ts

test-isolated-build:
	$(RUN) --min 5 $(PLUGIN)/tests/isolated-build.test.ts
	bash $(PLUGIN)/scripts/build-isolated.sh --check

test-ci-wiring:
	$(RUN) --min 12 $(PLUGIN)/tests/ci-wiring.test.ts
	node scripts/check-ci-wiring.mjs

test-updates:
	$(RUN) --min 40 $(PLUGIN)/tests/updates.test.ts

test-socratic:
	$(RUN) --min 10 $(PLUGIN)/tests/socratic.test.ts

test-importer:
	$(RUN) --min 9 $(PLUGIN)/tests/importer.test.ts

test-critic-and-cards:
	$(RUN) --min 11 $(PLUGIN)/tests/critic-and-cards.test.ts

build:
	cd $(PLUGIN) && npm ci --ignore-scripts && npm run build

isolated-build:
	bash $(PLUGIN)/scripts/build-isolated.sh --out dist/augmented-canvas-openrouter

clean:
	rm -rf $(PLUGIN)/dist $(PLUGIN)/node_modules $(PLUGIN)/main.js
