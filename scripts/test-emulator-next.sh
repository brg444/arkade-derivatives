#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp -R packages/contracts/{go,artifacts} "$tmp/"
cd "$tmp/go"
go get github.com/arkade-os/emulator/pkg/arkade@v0.2.2
go test -mod=mod -count=1 ./...
