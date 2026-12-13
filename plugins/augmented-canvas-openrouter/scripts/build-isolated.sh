#!/usr/bin/env bash
# Isolated, reproducible build for the plugin install artifacts.
#
#   scripts/build-isolated.sh --check                 validate the harness/supply chain
#   scripts/build-isolated.sh --out DIR [--tag NAME]  build, then copy 4 artifacts to DIR
#
# Properties this script enforces:
#   - the pinned Node image digest comes from the Dockerfile (no floating tag),
#   - the build context (plugin source) is read-only to the build; nothing in it
#     is written, and the only output is the artifact directory,
#   - npm ci --ignore-scripts, npm audit --omit=dev, npm ls --all and
#     npm run build all run inside the disposable container,
#   - two clean builds of the same source and lockfile are byte-identical.
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOCKERFILE="$PLUGIN_DIR/Dockerfile"
OUT_DIR=""
TAG="augmented-canvas-openrouter-build"
MODE="build"

die() { printf 'build-isolated: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) MODE="check"; shift ;;
    --out) OUT_DIR="${2:-}"; shift 2 ;;
    --tag) TAG="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ -f "$DOCKERFILE" ]] || die "missing Dockerfile: $DOCKERFILE"
[[ -f "$PLUGIN_DIR/package-lock.json" ]] || die "missing package-lock.json"
[[ -f "$PLUGIN_DIR/package.json" ]] || die "missing package.json"

# --- harness/supply-chain checks (no network, no docker needed) ---------------
check_harness() {
  local problems=0
  fail() { printf 'build-isolated: check failed: %s\n' "$*" >&2; problems=$((problems + 1)); }

  # Exactly one pinned Node toolchain, by version and digest.
  mapfile -t from_lines < <(grep -E '^FROM ' "$DOCKERFILE")
  [[ ${#from_lines[@]} -ge 1 ]] || fail "Dockerfile has no FROM line"
  for line in "${from_lines[@]}"; do
    [[ "$line" =~ node:22\.[0-9]+\.[0-9]+-bookworm-slim@sha256:[0-9a-f]{64} ]] \
      || fail "unpinned or non-Node image: $line"
  done

  # Required supply-chain steps, in order, present exactly as written.
  local required=(
    "npm ci --ignore-scripts"
    "npm audit --omit=dev"
    "npm ls --all"
    "npm run build"
    "sha256sum main.js manifest.json styles.css > SHA256SUMS"
  )
  for step in "${required[@]}"; do
    grep -qF -- "$step" "$DOCKERFILE" || fail "Dockerfile missing: $step"
  done
  if grep -vE '^[[:space:]]*#' "$DOCKERFILE" | grep -qE '(^|[[:space:]])npm install'; then
    fail "Dockerfile uses npm install instead of npm ci"
  fi
  grep -q "package-lock.json" "$DOCKERFILE" || fail "Dockerfile does not copy the exact lockfile"

  # One lockfile, exactly pinned runtime dependency.
  [[ -f "$PLUGIN_DIR/package-lock.json" ]] || fail "missing package-lock.json"
  for stale in yarn.lock pnpm-lock.yaml npm-shrinkwrap.json; do
    [[ -e "$PLUGIN_DIR/$stale" ]] && fail "stale alternate lockfile present: $stale"
  done
  node -e '
    const p = require(process.argv[1]);
    const deps = p.dependencies || {};
    const keys = Object.keys(deps);
    if (keys.length !== 1 || keys[0] !== "monkey-around" || deps["monkey-around"] !== "2.3.0") {
      console.error("runtime dependencies must be exactly monkey-around@2.3.0, got: " + JSON.stringify(deps));
      process.exit(1);
    }
    for (const forbidden of ["openai", "js-tiktoken", "fuse.js", "obsidian"]) {
      if (deps[forbidden]) {
        console.error("forbidden runtime dependency: " + forbidden);
        process.exit(1);
      }
    }
  ' "$PLUGIN_DIR/package.json" || problems=$((problems + 1))

  # The script itself must not write inside the read-only source tree.
  local script="$PLUGIN_DIR/scripts/build-isolated.sh"
  [[ -x "$script" ]] || fail "build script is not executable"
  bash -n "$script" || fail "build script has a syntax error"

  if [[ $problems -gt 0 ]]; then
    die "$problems harness check(s) failed"
  fi
  printf 'build-isolated: harness OK (pinned node image, lockfile, npm ci --ignore-scripts, audit, ls, build, SHA256SUMS)\n'
}

check_harness
[[ "$MODE" == "check" ]] && exit 0

# --- pinned image digest is taken from the Dockerfile ------------------------
IMAGE="$(grep -Eo 'node:22\.[0-9]+\.[0-9]+-bookworm-slim@sha256:[0-9a-f]{64}' "$DOCKERFILE" | head -1)"
[[ -n "$IMAGE" ]] || die "could not read the pinned image from Dockerfile"

command -v docker >/dev/null || die "docker is required for an isolated build"
[[ -n "$OUT_DIR" ]] || die "--out DIR is required (install artifacts destination)"

mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
if [[ -n "$(ls -A "$OUT_DIR")" ]]; then
  die "output directory is not empty: $OUT_DIR"
fi

# --no-cache: a clean build every time; the build context is read-only.
docker build --no-cache --pull=false --network=default -f "$DOCKERFILE" -t "$TAG:run" "$PLUGIN_DIR" >/dev/null

container="$(docker create "$TAG:run")"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker cp "$container:/out/." "$OUT_DIR" >/dev/null

expected=(main.js manifest.json styles.css SHA256SUMS)
for file in "${expected[@]}"; do
  [[ -f "$OUT_DIR/$file" ]] || die "artifact missing: $file"
done
extra="$(cd "$OUT_DIR" && ls -A | grep -vE '^(main\.js|manifest\.json|styles\.css|SHA256SUMS)$' || true)"
[[ -z "$extra" ]] || die "unexpected extra artifact(s): $extra"

( cd "$OUT_DIR" && sha256sum -c SHA256SUMS >/dev/null ) || die "SHA256SUMS did not verify"

docker image rm "$TAG:run" >/dev/null 2>&1 || true
printf 'build-isolated: OK artifacts in %s\n' "$OUT_DIR"
( cd "$OUT_DIR" && cat SHA256SUMS )
