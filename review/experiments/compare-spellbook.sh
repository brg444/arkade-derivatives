#!/usr/bin/env bash
set -euo pipefail
export SPELLBOOK_DIA="${1:?supply path to ts-sdk/packages/spellbook/lib/dia.ark}"
export WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cp -R packages/contracts/{go,artifacts} "$WORK/"
(cd packages/contracts; node --input-type=module <<'JS'
import { compile } from "@arkade-os/compiler";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
const files = Object.fromEntries(readdirSync("ark",{recursive:true}).filter(k=>k.endsWith(".ark")).map(k=>[k,readFileSync("ark/"+k,"utf8")]));
files["spellbook.ark"] = readFileSync(process.env.SPELLBOOK_DIA, "utf8");
files["dia_csfs.ark"] = files["dia_csfs.ark"]
  .replace("library DiaCsfs", 'import "./spellbook.ark";\nlibrary DiaCsfs')
  .replace(/    bytes body = [\s\S]*?    \/\/ Pinned/, "    // Pinned")
  .replaceAll("0x1002", "0x02")
  .replace('require(checkSigFromStack(sig, diaPk, message), "dia");',
    'DIA.verify(diaPk, bytes("BTC/USD"), price, time, nonce, intentExpiry, sig);');
if (!files["dia_csfs.ark"].includes("DIA.verify(")) throw Error("adapter did not apply");
const {artifact,diagnostics}=await compile({entry:"option_vault.ark",files},{optimize:true,debug:false});
if(!artifact || diagnostics?.some(d=>["warning","error"].includes(d.severity))) throw Error(JSON.stringify(diagnostics));
const path=process.env.WORK+"/artifacts/option_vault.artifact.json";
const old=JSON.parse(readFileSync(path,"utf8")).codeHash;
if(old===artifact.codeHash) throw Error("expected changed code");
console.log("original",old,"experiment",artifact.codeHash);
writeFileSync(path,JSON.stringify(artifact));
JS
)
(cd "$WORK/go"; go test -mod=readonly -v -count=1 -run '^TestBilateralOptionIntentAndVaultNativeArkd$' .)
