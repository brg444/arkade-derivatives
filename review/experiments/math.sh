#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
dir=$(cd "$(dirname "$0")" && pwd)
cp -R packages/contracts/{go,artifacts} "$tmp/"
cp "$dir/math_test.go" "$tmp/go/math_test.go"
cp "$dir/math.ark" "$tmp/math.ark"
sed "s|../../contracts/go/math.json|$tmp/go/math.json|" "$dir/math.mjs" | (cd packages/sdk; node --input-type=module)
(cd packages/contracts; WORK="$tmp" node --input-type=module <<'JS'
import { compile } from "@arkade-os/compiler";
import { readdirSync,readFileSync,writeFileSync } from "node:fs";
const files = Object.fromEntries(readdirSync("ark",{recursive:true}).filter(k=>k.endsWith(".ark")).map(k=>[k,readFileSync("ark/"+k,"utf8")]));
files["math.ark"]=readFileSync(process.env.WORK+"/math.ark","utf8");
const {artifact,diagnostics}=await compile({entry:"math.ark",files},{optimize:true,debug:false});
if(!artifact || diagnostics?.some(d=>["warning","error"].includes(d.severity)))throw Error(JSON.stringify(diagnostics));
writeFileSync(process.env.WORK+"/artifacts/math.artifact.json",JSON.stringify(artifact));
JS
)
(cd "$tmp/go";go test -mod=readonly -v -count=1 -run '^TestMathParity$' .)
