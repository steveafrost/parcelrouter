#!/usr/bin/env bash
# Check that the deployed vendored copy matches the canonical checkout.
#
# The two trees drifted once and the running board lost its publisher. Run this
# before every deploy and after every sync:
#
#   scripts/check-deploy-parity.sh [canonical-dir] [vendored-dir]
#
# Exit 0 means the source trees match and the vendored compose forwards every
# runtime variable the code reads. Any other result prints what is missing.
set -uo pipefail

CANONICAL="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
VENDORED="${2:-$HOME/Docker/parcel-tracker}"
fail=0

say() { printf '%s\n' "$*"; }

if [ ! -d "$VENDORED" ]; then
  say "FAIL vendored copy not found: $VENDORED"
  exit 2
fi

say "canonical: $CANONICAL"
say "vendored:  $VENDORED"

# 1. Runtime source and build inputs must be identical.
for path in src public Dockerfile package.json package-lock.json tsconfig.json; do
  if [ ! -e "$CANONICAL/$path" ]; then
    say "FAIL canonical is missing $path"
    fail=1
    continue
  fi
  if [ ! -e "$VENDORED/$path" ]; then
    say "FAIL vendored copy is missing $path"
    fail=1
    continue
  fi
  drift=$(diff -rq --exclude=.DS_Store "$CANONICAL/$path" "$VENDORED/$path" 2>&1)
  if [ -n "$drift" ]; then
    say "FAIL drift in $path:"
    printf '%s\n' "$drift" | sed 's/^/  /'
    fail=1
  fi
done

# 2. The vendored compose must pass every variable the services read.
for name in \
  PARCEL_API_KEY \
  PARCEL_TRACKER_AUTH_TOKEN \
  PARCEL_TRACKER_SESSION_TTL_SECONDS \
  WEBHOOK_URL \
  WEBHOOK_SECRET \
  WEBHOOK_TIMEOUT_MS \
  TRMNL_WEBHOOK_UUID \
  TRMNL_POSTING_ENABLED
do
  if ! grep -q -- "$name" "$VENDORED/docker-compose.yml" 2>/dev/null; then
    say "FAIL vendored compose does not forward $name"
    fail=1
  fi
done

# 3. The publisher must exist in the canonical source. Its absence is the
#    exact defect that silenced the board on 2026-11-30.
for file in status-extractor trmnl-poster status-event-service; do
  if [ ! -f "$CANONICAL/src/services/$file.ts" ]; then
    say "FAIL canonical publisher file is missing: src/services/$file.ts"
    fail=1
  fi
done

# 4. Every image must name its source commit.
if ! grep -q 'org.opencontainers.image.revision' "$CANONICAL/Dockerfile" 2>/dev/null; then
  say "FAIL Dockerfile does not set org.opencontainers.image.revision"
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  say "NOT READY: sync the vendored copy from canonical and fix the compose before deploying."
  exit 1
fi

say "OK: source trees match, compose forwards the runtime variables, publisher present, image labels its revision."
