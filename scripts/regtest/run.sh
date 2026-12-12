#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# The upstream stack uses fixed local ports and synthetic credentials.
[[ ${DOCKER_CONTEXT:-} =~ ^colima-deriv-ci-[0-9]+$ ]] || {
  echo "Select a disposable colima-deriv-ci-<digits> context. See CONTRIBUTING.md." >&2
  exit 1
}
docker info >/dev/null
pin=66554d968ecfa6320d23dbda9b46abb1ac8acb2d
if [[ -z ${ARKADE_REGTEST_DIR:-} ]]; then
  # Colima mounts the home directory by default. Compose needs the fixture files.
  ARKADE_REGTEST_DIR="$HOME/.cache/arkade-derivatives/regtest-$pin"
  if [[ ! -d $ARKADE_REGTEST_DIR/.git ]]; then
    git init -q "$ARKADE_REGTEST_DIR"
    git -C "$ARKADE_REGTEST_DIR" remote add origin https://github.com/ArkLabsHQ/arkade-regtest.git
  fi
  if [[ $(git -C "$ARKADE_REGTEST_DIR" rev-parse --verify HEAD 2>/dev/null || true) != "$pin" ]]; then
    git -C "$ARKADE_REGTEST_DIR" fetch --depth=1 origin "$pin"
    git -C "$ARKADE_REGTEST_DIR" checkout --detach "$pin"
  fi
fi
[[ $(git -C "$ARKADE_REGTEST_DIR" rev-parse HEAD) == "$pin" ]]
export MEMPOOL_WEB_PORT=13901
regtest() { node "$ARKADE_REGTEST_DIR/regtest.mjs" "$@"; }
start_profile() { regtest start --profile "$1" --env "$PWD/scripts/regtest/arkd.env"; }
start_profile base
# Core 31 can lose the loaded wallet when Compose recreates the base services.
if [[ $(regtest rpc listwallets | tr -d '[:space:]') == '["default"]' ]]; then
  regtest rpc unloadwallet default
  regtest rpc loadwallet default true
fi
start_profile ark
node examples/series-trade/trade.mjs regtest
