package contractstest

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/offchain"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	app "github.com/arkade-os/arkd/pkg/arkd-signer/core/application"
	"github.com/arkade-os/arkd/pkg/arkd-signer/core/domain"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/arkade-os/emulator/pkg/emulator"
	"github.com/btcsuite/btcd/blockchain"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
	"github.com/btcsuite/btcwallet/waddrmgr"
	"math/big"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type prev struct{ txscript.PrevOutputFetcher }

func (prev) FetchPrevOutArkTx(wire.OutPoint) *wire.MsgTx   { panic("unexpected prev tx access") }
func (prev) FetchVtxoPrevOutPkScript(wire.OutPoint) []byte { panic("unexpected script access") }
func TestSignerParity(t *testing.T) {
	var data struct {
		Trees []struct {
			Name, Pk string
			Legacy   bool
			Args     map[string]string
			Leaves   []struct{ Name, Script, Control string }
		}
		Vectors []struct {
			Name, Tx, Cp, Message string
			Legacy                bool
			Scripts, Hashes       []string
		}
		Checkpoint string
	}
	fail := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	read := func(path string, obj any) { b, e := os.ReadFile(path); fail(e); fail(json.Unmarshal(b, obj)) }
	root := os.Getenv("WORK")
	read(filepath.Join(root, "vectors.json"), &data)
	if len(data.Trees) != 16 || len(data.Vectors) != 54 {
		t.Fatal("fixture count")
	}
	files, e := filepath.Glob(filepath.Join(root, "artifacts/*.artifact.json"))
	fail(e)
	artifacts := map[string]artifactFile{}
	for _, p := range files {
		var a artifactFile
		read(p, &a)
		artifacts[a.ContractName] = a
	}
	op := privKeyFromByte(1).PubKey()
	cfg := operatorConfig{op, testOperatorExitDelay}
	emu, e := schnorr.ParsePubKey(xOnlyPub(privKeyFromByte(31)))
	fail(e)
	for _, v := range data.Trees {
		t.Run(v.Name+mode(v.Legacy), func(t *testing.T) {
			check := func(e error) {
				t.Helper()
				if e != nil {
					t.Fatal(e)
				}
			}
			a := artifacts[v.Name]
			args := map[string][]byte{}
			for k, s := range v.Args {
				if strings.HasPrefix(s, "#") {
					i, _ := new(big.Int).SetString(s[1:], 10)
					args[k] = scriptNumBytes(i)
				} else {
					args[k] = mustHex(t, s)
				}
			}
			scripts := map[string][]byte{}
			for _, f := range a.Functions {
				if f.Arkade != nil {
					b, e := encodeScriptAsm(f.Arkade.Asm, args, cfg, nil)
					check(e)
					scripts[f.Name] = b
				}
			}
			var closures []script.Closure
			for _, f := range a.Functions {
				for _, l := range f.Leaves {
					var asm []string
					for _, tok := range l.Asm {
						if v.Legacy && strings.HasPrefix(tok, "<OPERATOR_KEY:") {
							fn := strings.TrimSuffix(strings.TrimPrefix(tok, "<OPERATOR_KEY:"), ">")
							if !slices.Contains(l.Asm, "OP_CHECKSEQUENCEVERIFY") && !slices.Contains(l.Asm, "<OPERATOR_KEY>") {
								asm = append(asm, "<OPERATOR_KEY>", "OP_CHECKSIGVERIFY")
							}
							args["emu"+fn] = schnorr.SerializePubKey(arkade.ComputeArkadeScriptPublicKey(emu, arkade.ArkadeScriptHash(scripts[fn])))
							tok = "<emu" + fn + ">"
						}
						asm = append(asm, tok)
					}
					b, e := encodeScriptAsm(asm, args, cfg, scripts)
					check(e)
					want := v.Leaves[len(closures)]
					if l.Name != want.Name || hex.EncodeToString(b) != want.Script {
						t.Fatalf("leaf %s vs %s: %x vs %s", l.Name, want.Name, b, want.Script)
					}
					c, e := script.DecodeClosure(b)
					check(e)
					closures = append(closures, c)
				}
			}
			if len(closures) != len(v.Leaves) {
				t.Fatal("leaf count")
			}
			key, tree, e := (&script.TapscriptsVtxoScript{Closures: closures}).TapTree()
			check(e)
			if hex.EncodeToString(p2trScript(schnorr.SerializePubKey(key))) != v.Pk {
				t.Fatal("output key")
			}
			for _, l := range v.Leaves {
				pr, e := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(mustHex(t, l.Script)).TapHash())
				check(e)
				if hex.EncodeToString(pr.ControlBlock) != l.Control {
					t.Fatal("control block", l.Name)
				}
			}
			t.Log("leaves", len(closures))
		})
	}
	ctx := context.Background()
	svc := app.New([]*domain.SignerKey{domain.NewSignerKey(privKeyFromByte(1), 0, true)}, emulator.New(arkade.DefaultComputeLimits()))
	for _, v := range data.Vectors {
		t.Run(v.Name+mode(v.Legacy), func(t *testing.T) {
			check := func(e error) {
				t.Helper()
				if e != nil {
					t.Fatal(e)
				}
			}
			p, e := psbt.NewFromRawBytes(strings.NewReader(v.Tx), true)
			check(e)
			check(blockchain.CheckTransactionSanity(btcutil.NewTx(p.UnsignedTx)))
			fetch, e := txutils.GetPrevOutputFetcher(p)
			check(e)
			hashes := txscript.NewTxSigHashes(p.UnsignedTx, fetch)
			for k, want := range v.Hashes {
				i := k
				if v.Cp == "" {
					i++
				}
				leaf := txscript.NewBaseTapLeaf(p.Inputs[i].TaprootLeafScript[0].Script)
				got, e := arkade.CalcArkadeScriptSignatureHash(hashes, txscript.SigHashDefault, p.UnsignedTx, i, prev{fetch}, leaf)
				check(e)
				if hex.EncodeToString(got) != want {
					t.Fatal("sighash", i)
				}
			}
			t.Log("matched sighashes", len(v.Hashes))
			if v.Legacy {
				return
			}
			if v.Cp != "" {
				cp, e := psbt.NewFromRawBytes(strings.NewReader(v.Cp), true)
				check(e)
				check(blockchain.CheckTransactionSanity(btcutil.NewTx(cp.UnsignedTx)))
				l := cp.Inputs[0].TaprootLeafScript[0]
				cb, e := txscript.ParseControlBlock(l.ControlBlock)
				check(e)
				var outs []*wire.TxOut
				for _, out := range p.UnsignedTx.TxOut {
					if !bytes.Equal(out.PkScript, txutils.ANCHOR_PKSCRIPT) {
						outs = append(outs, out)
					}
				}
				if len(outs)+1 != len(p.UnsignedTx.TxOut) {
					t.Fatal("anchor count")
				}
				aa, cc, e := offchain.BuildTxsWithFee([]offchain.VtxoInput{{Outpoint: &cp.UnsignedTx.TxIn[0].PreviousOutPoint, Amount: cp.Inputs[0].WitnessUtxo.Value, RevealedTapscripts: v.Scripts, Tapscript: &waddrmgr.Tapscript{ControlBlock: cb, RevealedScript: l.Script}}}, outs, mustHex(t, data.Checkpoint))
				check(e)
				if aa.UnsignedTx.TxID() != p.UnsignedTx.TxID() || cc[0].UnsignedTx.TxID() != cp.UnsignedTx.TxID() {
					t.Fatal("reconstruction")
				}
				signed, e := svc.SignOffchainTx(ctx, emulator.OffchainTx{ArkTx: p, Checkpoints: []*psbt.Packet{cp}}, emulator.OffchainData{})
				check(e)
				for _, sp := range []*psbt.Packet{signed.ArkTx, signed.Checkpoints[0]} {
					f, e := txutils.GetPrevOutputFetcher(sp)
					check(e)
					idx, e := script.VerifyTapscriptSigs(sp, f)
					check(e)
					if len(idx) != 1 {
						t.Fatal("signed inputs")
					}
				}
				return
			}
			var canonical string
			if strings.Contains(v.Name, "register") {
				var msg intent.RegisterMessage
				check(msg.Decode(v.Message))
				canonical, e = msg.Encode()
			} else {
				var msg intent.DeleteMessage
				check(msg.Decode(v.Message))
				canonical, e = msg.Encode()
			}
			check(e)
			proof := intent.Proof{Packet: *p}
			fee, e := proof.Fees()
			check(e)
			expectedFee := int64(0)
			if strings.HasPrefix(v.Name, "fee-") {
				expectedFee = 1000
			}
			if fee != expectedFee {
				t.Fatal("fee", fee)
			}
			keys := []*btcec.PublicKey{op}
			entries, e := arkade.FindEmulatorPacket(p.UnsignedTx)
			check(e)
			for _, en := range entries {
				keys = append(keys, arkade.ComputeArkadeScriptPublicKey(op, arkade.ArkadeScriptHash(en.Script)))
			}
			check(intent.Verify(v.Tx, canonical, keys))
			weight := p.UnsignedTx.SerializeSizeStripped()*3 + p.UnsignedTx.SerializeSize()
			t.Log("weight", weight, "WU", "fee", fee)
			if strings.Contains(v.Name, "batch") {
				count := 3
				if strings.HasSuffix(v.Name, "delete") {
					count = 2
				}
				for _, cap := range []int{count*4 - 1, count * 4} {
					limits := arkade.DefaultComputeLimits()
					limits[arkade.OP_INSPECTINTENTMESSAGE] = cap
					_, err := emulator.New(limits).EmulateBatchRegistration(ctx, emulator.Proof{Proof: proof, Message: canonical}, emulator.OffchainData{})
					t.Log("reduced per-input cap", cap, "aggregate", 4*cap, "result", err)
					if err != nil && !strings.Contains(err.Error(), "OP_INSPECTINTENTMESSAGE exceeded request execution limit") {
						t.Fatal(err)
					}
					if (err == nil) != (cap == count*4) {
						t.Fatal("inspection budget")
					}
				}
			}
			signed, e := svc.SignIntent(ctx, emulator.Proof{Proof: proof, Message: canonical}, emulator.OffchainData{})
			check(e)
			encoded, e := signed.B64Encode()
			check(e)
			check(intent.Verify(encoded, canonical, keys[:1]))
		})
	}
}
func mode(legacy bool) string {
	if legacy {
		return "-legacy"
	}
	return "-native"
}
