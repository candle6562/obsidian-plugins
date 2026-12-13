# Pinned toolchain for the reproducible, disposable build.
# node:22.20.0-bookworm-slim digest is recorded so the toolchain cannot drift.
FROM node:22.20.0-bookworm-slim@sha256:b21fe589dfbe5cc39365d0544b9be3f1f33f55f3c86c87a76ff65a02f8f5848e AS build

WORKDIR /build
ENV NPM_CONFIG_AUDIT=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_UPDATE_NOTIFIER=false

# Exact-pinned lockfile only: no npm install, no lifecycle scripts.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json esbuild.config.mjs manifest.json styles.css LICENSE NOTICE ./
COPY src ./src

# Supply-chain gates run inside the disposable container, before the bundle.
RUN npm audit --omit=dev
RUN npm ls --all
RUN OUT_DIR=/out npm run build

# Install artifacts: exactly main.js, manifest.json, styles.css and SHA256SUMS.
# esbuild (OUT_DIR=/out) already wrote main.js; add the static install files.
RUN cp manifest.json styles.css /out/ \
 && cd /out \
 && sha256sum main.js manifest.json styles.css > SHA256SUMS

FROM node:22.20.0-bookworm-slim@sha256:b21fe589dfbe5cc39365d0544b9be3f1f33f55f3c86c87a76ff65a02f8f5848e AS artifacts
COPY --from=build /out /out
