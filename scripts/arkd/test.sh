#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pin=e271ff2713c4bc40ba304d49e328a35949ce3ee3
if [[ -n "${ARKD_REPO:-}" ]]; then
  mkdir "$tmp/arkd"
  git -C "$ARKD_REPO" archive "$pin" | tar xf - -C "$tmp/arkd"
else
  git clone --quiet --depth 1 --branch v0.9.27 https://github.com/arkade-os/arkd.git "$tmp/arkd"
  test "$(git -C "$tmp/arkd" rev-parse HEAD)" = "$pin"
fi

# Use the release's local ark-lib replacement and real signer in a disposable module.
export WORK="$tmp"
node packages/sdk/scripts/signer-vectors.mjs "$tmp/vectors.json"
cp -R packages/contracts/artifacts "$tmp/"
suite="$tmp/arkd/pkg/arkd-signer/derivatives"
mkdir "$suite"
cp scripts/arkd/parity_test.go packages/contracts/go/helpers_test.go "$suite/"
cd "$suite/.."
# ark-lib supplies the wallet dependencies needed to reconstruct checkpoints.
go work init . ../ark-lib
go test -mod=readonly -count=1 -v ./derivatives
