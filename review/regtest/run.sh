#!/usr/bin/env bash
set -euo pipefail
umask 077
dir=$(cd "$(dirname "$0")" && pwd)
[[ "${DOCKER_CONTEXT:-}" =~ ^colima-deriv-ci-[0-9]+$ ]] || { echo "Requires a disposable deriv-ci Colima context"; exit 1; }
test -n "${REGTEST_FAUCET_PASSWORD:-}"
export RESULTS=$(mktemp -d)
echo "$RESULTS"
cd packages/infra
for task in live fee order2 refund open audit redeem short; do
  echo "$task"
  cat "$dir/common.mjs" "$dir/$task.mjs" | node --input-type=module | tee "$RESULTS/$task.log"
done
