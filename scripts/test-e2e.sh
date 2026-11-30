#!/usr/bin/env bash
# End-to-end tests against a real production build: HTTP routes, real Base Sepolia transactions, real Chromium.
#
#   bun run test:e2e                          build, start on :3111, run all three suites, stop
#   TEST_BASE_URL=https://x.vercel.app bun run test:e2e   test an already running deployment (no build)
#   SKIP_BUILD=1 / TEST_ONCHAIN=0 / TEST_PORT=3200        reuse .next, skip the onchain suite, change port
#
# The onchain suite spends a little testnet ETH from DEPLOYER_PRIVATE_KEY and leaves one paused test ITF on the
# factory per run (logged in tests/.artifacts/test-etfs.txt). `bun tests/recover.ts` returns leftover test ETH.
set -uo pipefail
cd "$(dirname "$0")/.."

mkdir -p tests/.artifacts
PORT="${TEST_PORT:-3111}"
SERVER_PID=""
if [ -z "${TEST_BASE_URL:-}" ]; then
  export TEST_BASE_URL="http://localhost:${PORT}"
  if curl -sf -o /dev/null "${TEST_BASE_URL}/terms"; then
    echo "Something is already serving ${TEST_BASE_URL}; set TEST_PORT or stop it." >&2
    exit 1
  fi
  if [ "${SKIP_BUILD:-0}" != "1" ]; then npx next build --no-lint || exit 1; fi
  npx next start -p "${PORT}" > tests/.artifacts/server.log 2>&1 &
  SERVER_PID=$!
  trap 'kill ${SERVER_PID} 2>/dev/null' EXIT
  for _ in $(seq 1 60); do curl -sf -o /dev/null "${TEST_BASE_URL}/terms" && break; sleep 1; done
fi
echo "Testing ${TEST_BASE_URL}"

status=0
for suite in http onchain browser; do
  echo "=== ${suite}"
  TEST_ENV=1 bun test "tests/e2e/${suite}.test.ts" --timeout 300000 || status=1
done
exit ${status}
