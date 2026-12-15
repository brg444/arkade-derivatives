#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/packages/contracts" "$tmp/test"
cp -R packages/contracts/artifacts "$tmp/packages/contracts/"
cp -R test/vm-parity "$tmp/test/"
cd "$tmp/test/vm-parity"
go get github.com/arkade-os/emulator/pkg/arkade@v0.2.2
go test -mod=mod -count=1 ./...
