#!/usr/bin/env bash
# Post-deploy smoke check for the running Parcel Router container.
#
#   scripts/check-running-board.sh [container-name] [host-port]
#
# Fails when the image lacks the delivery-board publisher, or when /health says
# the board is not configured or posting is disabled. It never changes anything.
set -uo pipefail

CONTAINER="${1:-parcel-tracker}"
PORT="${2:-9001}"
fail=0

for file in status-extractor trmnl-poster status-event-service; do
  if ! docker exec "$CONTAINER" test -f "/app/dist/services/$file.js" 2>/dev/null; then
    echo "FAIL $CONTAINER has no /app/dist/services/$file.js"
    fail=1
  fi
done

health=$(curl -fsS "http://127.0.0.1:$PORT/health" 2>/dev/null) || {
  echo "FAIL http://127.0.0.1:$PORT/health did not answer"
  exit 2
}

printf '%s' "$health" | python3 -c '
import json, sys

data = json.load(sys.stdin)
board = data.get("board") or {}
print("board:", json.dumps(board, sort_keys=True))
print("parcelSyncEnabled:", data.get("parcelSyncEnabled"))
print("webhookEnabled:", data.get("webhookEnabled"))

if "board" not in data:
    print("FAIL /health has no board section; the running image predates the check")
    sys.exit(1)
if not board.get("configured"):
    print("FAIL board.configured is false; TRMNL_WEBHOOK_UUID is not set in the container")
    sys.exit(1)
if not board.get("postingEnabled"):
    print("FAIL board.postingEnabled is false; TRMNL_POSTING_ENABLED is off")
    sys.exit(1)
if board.get("pending", 0) > 0 and (board.get("lastAcceptedAgeHours") or 0) > 48:
    print("WARN the queue has pending events and no accepted post for more than 48 hours")
sys.exit(0)
' || fail=1

if [ "$fail" -ne 0 ]; then
  echo "NOT HEALTHY: the running container does not match the delivery-board code."
  exit 1
fi

echo "OK: publisher present and the board is configured and enabled."
