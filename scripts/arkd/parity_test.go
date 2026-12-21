package contractstest

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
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
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/psbt/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
	"github.com/btcsuite/btcwallet/waddrmgr"
)

const (
	testOperatorExitDelay int64 = 2_048
	testFallbackDelay     int64 = 2_591_744
	testFinalExitDelay    int64 = 108_032
	testEmergencyDelay    int64 = 2_591_744
)

type artifactFile struct {
	ContractName string             `json:"contractName"`
	Functions    []artifactFunction `json:"functions"`
}

type artifactFunction struct {
	Name   string          `json:"name"`
	Arkade *artifactArkade `json:"arkade,omitempty"`
	Leaves []artifactLeaf  `json:"leaves"`
}

type artifactArkade struct {
	Asm []string `json:"asm"`
}

type artifactLeaf struct {
	Name string   `json:"name"`
	Asm  []string `json:"asm"`
}

type operatorConfig struct {
	operatorKey       *btcec.PublicKey
	operatorExitDelay int64
}

type compiledContract struct {
	arkadeScripts map[string][]byte
	leafScripts   map[string][]byte
	controlBlocks map[string][]byte
	pkScript      []byte
}

func privKeyFromByte(b byte) *btcec.PrivateKey {
	var raw [32]byte
	raw[0] = 0x5d
	raw[31] = b
	priv, _ := btcec.PrivKeyFromBytes(raw[:])
	return priv
}

func xOnlyPub(priv *btcec.PrivateKey) []byte { return schnorr.SerializePubKey(priv.PubKey()) }

func p2trScript(xOnlyKey []byte) []byte {
	out := make([]byte, 34)
	out[0] = txscript.OP_1
	out[1] = 0x20
	copy(out[2:], xOnlyKey)
	return out
}

func scriptNumBytes(v *big.Int) []byte {
	if v.Sign() == 0 {
		return nil
	}
	neg := v.Sign() < 0
	abs := new(big.Int).Abs(v).Bytes()
	out := make([]byte, len(abs))
	for i := range abs {
		out[i] = abs[len(abs)-1-i]
	}
	if out[len(out)-1]&0x80 != 0 {
		if neg {
			out = append(out, 0x80)
		} else {
			out = append(out, 0x00)
		}
	} else if neg {
		out[len(out)-1] |= 0x80
	}
	return out
}

func int64Bytes(n int64) []byte { return scriptNumBytes(big.NewInt(n)) }

func exitSequence(seconds int64) int64 {
	if seconds <= 0 || seconds%512 != 0 {
		panic(fmt.Sprintf("exit delay must be a positive multiple of 512: %d", seconds))
	}
	return 0x400000 | (seconds / 512)
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("decode hex %q: %v", s, err)
	}
	return b
}

func dummyOutPoint(tag byte, vout uint32) wire.OutPoint {
	var h chainhash.Hash
	h[0] = tag
	return wire.OutPoint{Hash: h, Index: vout}
}

func makeAssetId(tag byte, gidx uint16) asset.AssetId {
	var h chainhash.Hash
	h[0] = tag
	return asset.AssetId{Txid: h, Index: gidx}
}

func makeAssetPacketTxOut(t *testing.T, pkt asset.Packet) *wire.TxOut {
	t.Helper()
	scr, err := extension.Extension{pkt}.Serialize()
	if err != nil {
		t.Fatalf("serialize asset extension: %v", err)
	}
	return wire.NewTxOut(0, scr)
}

func encodeScriptAsm(
	tokens []string,
	args map[string][]byte,
	cfg operatorConfig,
	arkadeScripts map[string][]byte,
) ([]byte, error) {
	b := txscript.NewScriptBuilder()
	for _, tok := range tokens {
		switch {
		case strings.HasPrefix(tok, "<") && strings.HasSuffix(tok, ">"):
			inner := tok[1 : len(tok)-1]
			switch {
			case inner == "OPERATOR_KEY":
				b.AddData(schnorr.SerializePubKey(cfg.operatorKey))
			case inner == "OPERATOR_EXIT_DELAY":
				b.AddData(int64Bytes(exitSequence(cfg.operatorExitDelay)))
			case strings.HasPrefix(inner, "OPERATOR_KEY:"):
				fn := strings.TrimPrefix(inner, "OPERATOR_KEY:")
				scr, ok := arkadeScripts[fn]
				if !ok {
					return nil, fmt.Errorf("missing arkade script for %s", fn)
				}
				tweaked := arkade.ComputeArkadeScriptPublicKey(cfg.operatorKey, arkade.ArkadeScriptHash(scr))
				b.AddData(schnorr.SerializePubKey(tweaked))
			case strings.HasPrefix(inner, "TWEAK:"):
				parts := strings.Split(inner, ":")
				if len(parts) != 3 {
					return nil, fmt.Errorf("bad tweak placeholder %s", tok)
				}
				baseRaw, ok := args[parts[1]]
				if !ok {
					return nil, fmt.Errorf("missing tweak key arg %s", parts[1])
				}
				basePub, err := schnorr.ParsePubKey(baseRaw)
				if err != nil {
					return nil, fmt.Errorf("parse tweak key %s: %w", parts[1], err)
				}
				scr, ok := arkadeScripts[parts[2]]
				if !ok {
					return nil, fmt.Errorf("missing arkade script for %s", parts[2])
				}
				tweaked := arkade.ComputeArkadeScriptPublicKey(basePub, arkade.ArkadeScriptHash(scr))
				b.AddData(schnorr.SerializePubKey(tweaked))
			default:
				val, ok := args[inner]
				if !ok {
					return nil, fmt.Errorf("missing constructor arg %s", inner)
				}
				b.AddData(val)
			}
		case strings.HasPrefix(tok, "OP_"):
			op, ok := arkade.OpcodeByName[tok]
			if !ok {
				return nil, fmt.Errorf("unknown opcode %s", tok)
			}
			b.AddOp(op)
		case strings.HasPrefix(tok, "0x"):
			raw, err := hex.DecodeString(strings.TrimPrefix(tok, "0x"))
			if err != nil {
				return nil, fmt.Errorf("decode hex %s: %w", tok, err)
			}
			b.AddData(raw)
		default:
			n, ok := new(big.Int).SetString(tok, 10)
			if !ok {
				return nil, fmt.Errorf("unsupported asm token %q", tok)
			}
			b.AddData(scriptNumBytes(n))
		}
	}
	return b.Script()
}

func compileArtifact(t *testing.T, art artifactFile, args map[string][]byte, cfg operatorConfig) compiledContract {
	t.Helper()
	arkScripts := make(map[string][]byte)
	for _, fn := range art.Functions {
		if fn.Arkade == nil {
			continue
		}
		scr, err := encodeScriptAsm(fn.Arkade.Asm, args, cfg, nil)
		if err != nil {
			t.Fatalf("compile %s.%s arkade: %v", art.ContractName, fn.Name, err)
		}
		arkScripts[fn.Name] = scr
	}
	leafScripts := make(map[string][]byte)
	var closures []script.Closure
	var leafNames []string
	var tapLeaves []txscript.TapLeaf
	for _, fn := range art.Functions {
		for _, leaf := range fn.Leaves {
			scr, err := encodeScriptAsm(leaf.Asm, args, cfg, arkScripts)
			if err != nil {
				t.Fatalf("compile %s.%s leaf: %v", art.ContractName, leaf.Name, err)
			}
			leafScripts[leaf.Name] = scr
			closure, err := script.DecodeClosure(scr)
			if err != nil {
				t.Fatalf("decode closure %s.%s: %v", art.ContractName, leaf.Name, err)
			}
			closures = append(closures, closure)
			leafNames = append(leafNames, leaf.Name)
			tapLeaves = append(tapLeaves, txscript.NewBaseTapLeaf(scr))
		}
	}
	tapKey, _, err := (&script.TapscriptsVtxoScript{Closures: closures}).TapTree()
	if err != nil {
		t.Fatalf("build tap tree for %s: %v", art.ContractName, err)
	}
	assembled := txscript.AssembleTaprootScriptTree(tapLeaves...)
	unspendable := script.UnspendableKey()
	controlBlocks := make(map[string][]byte, len(leafNames))
	for i, name := range leafNames {
		cb := assembled.LeafMerkleProofs[i].ToControlBlock(unspendable)
		cbBytes, err := cb.ToBytes()
		if err != nil {
			t.Fatalf("control block %s.%s: %v", art.ContractName, name, err)
		}
		controlBlocks[name] = cbBytes
	}
	return compiledContract{
		arkadeScripts: arkScripts,
		leafScripts:   leafScripts,
		controlBlocks: controlBlocks,
		pkScript:      p2trScript(schnorr.SerializePubKey(tapKey)),
	}
}

type mockPrevOuts struct {
	outputs map[wire.OutPoint]*wire.TxOut
}

func (m *mockPrevOuts) FetchPrevOutput(op wire.OutPoint) *wire.TxOut { return m.outputs[op] }
func (m *mockPrevOuts) FetchPrevOutArkTx(wire.OutPoint) *wire.MsgTx  { return nil }
func (m *mockPrevOuts) FetchVtxoPrevOutPkScript(op wire.OutPoint) []byte {
	if out := m.outputs[op]; out != nil {
		return out.PkScript
	}
	return nil
}

func mustArkadeSighash(t *testing.T, tx *wire.MsgTx, prevs *mockPrevOuts, idx int, leafScript []byte) []byte {
	t.Helper()
	h, err := arkade.CalcArkadeScriptSignatureHash(
		txscript.NewTxSigHashes(tx, prevs),
		txscript.SigHashDefault,
		tx,
		idx,
		prevs,
		txscript.NewBaseTapLeaf(leafScript),
	)
	if err != nil {
		t.Fatalf("CalcArkadeScriptSignatureHash: %v", err)
	}
	return h
}

func execArkadeLeaf(
	t *testing.T,
	bound compiledContract,
	fnName string,
	operatorPub *btcec.PublicKey,
	tx *wire.MsgTx,
	inputIdx int,
	prevOuts *mockPrevOuts,
	witness wire.TxWitness,
	opts ...arkade.ExecuteOption,
) error {
	t.Helper()
	ptx, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatalf("new psbt: %v", err)
	}
	ptx.Inputs[inputIdx].TaprootLeafScript = []*psbt.TaprootTapLeafScript{{
		Script:      bound.leafScripts[fnName],
		LeafVersion: txscript.BaseLeafVersion,
	}}
	parsed, err := arkade.ReadArkadeScript(ptx, operatorPub, arkade.EmulatorEntry{
		Vin:     uint16(inputIdx),
		Script:  bound.arkadeScripts[fnName],
		Witness: witness,
	})
	if err != nil {
		return err
	}
	return parsed.Execute(tx, prevOuts, inputIdx, opts...)
}

func execTapscriptLeaf(
	t *testing.T,
	bound compiledContract,
	leafName string,
	tx *wire.MsgTx,
	inputIdx int,
	prevOuts map[wire.OutPoint]*wire.TxOut,
	stackWitness wire.TxWitness,
) error {
	t.Helper()
	runTx := tx.Copy()
	wit := make(wire.TxWitness, 0, len(stackWitness)+2)
	wit = append(wit, stackWitness...)
	wit = append(wit, bound.leafScripts[leafName], bound.controlBlocks[leafName])
	runTx.TxIn[inputIdx].Witness = wit
	fetcher := txscript.NewMultiPrevOutFetcher(prevOuts)
	sigHashes := txscript.NewTxSigHashes(runTx, fetcher)
	prevOut := prevOuts[runTx.TxIn[inputIdx].PreviousOutPoint]
	flags := txscript.StandardVerifyFlags | txscript.ScriptVerifyTaproot |
		txscript.ScriptVerifyCheckSequenceVerify | txscript.ScriptVerifyCheckLockTimeVerify
	vm, err := txscript.NewEngine(prevOut.PkScript, runTx, inputIdx, flags, nil, sigHashes, prevOut.Value, fetcher)
	if err != nil {
		return err
	}
	return vm.Execute()
}

func loadArtifactsFromWork(t *testing.T) map[string]artifactFile {
	t.Helper()
	root := os.Getenv("WORK")
	files, err := filepath.Glob(filepath.Join(root, "artifacts/*.artifact.json"))
	if err != nil {
		t.Fatalf("glob artifacts: %v", err)
	}
	artifacts := map[string]artifactFile{}
	for _, p := range files {
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		var a artifactFile
		if err := json.Unmarshal(raw, &a); err != nil {
			t.Fatalf("parse %s: %v", p, err)
		}
		artifacts[a.ContractName] = a
	}
	return artifacts
}

type prev struct{ txscript.PrevOutputFetcher }

func (prev) FetchPrevOutArkTx(wire.OutPoint) *wire.MsgTx   { panic("unexpected prev tx access") }
func (prev) FetchVtxoPrevOutPkScript(wire.OutPoint) []byte { panic("unexpected script access") }

func TestSignerParity(t *testing.T) {
	var data struct {
		Trees []struct {
			Name, Pk string
			Args     map[string]string
			Leaves   []struct{ Name, Script, Control string }
		}
		Vectors []struct {
			Name, Tx, Cp, Message string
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
	if len(data.Trees) != 8 || len(data.Vectors) != 35 {
		t.Fatal("fixture count")
	}
	artifacts := loadArtifactsFromWork(t)
	op := privKeyFromByte(1).PubKey()
	cfg := operatorConfig{op, testOperatorExitDelay}
	for _, v := range data.Trees {
		t.Run(v.Name, func(t *testing.T) {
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
					b, e := encodeScriptAsm(l.Asm, args, cfg, scripts)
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
	svc := app.New([]*domain.SignerKey{domain.NewSignerKey(privKeyFromByte(1), 0, true)}, emulator.New(arkade.DefaultComputeLimits()), nil)
	for _, v := range data.Vectors {
		t.Run(v.Name, func(t *testing.T) {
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
				// Compiler 0.3.0 IR deduplicates tx.proof.field("type") across the register/delete branch:
				// register executes 3 OP_INSPECTINTENTMESSAGE per leg (48 total across 16 legs),
				// delete executes 1 per leg (16 total across 16 legs).
				count := 3
				if strings.HasSuffix(v.Name, "delete") {
					count = 1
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

// Negative reboard & intent-message canonicalization checks (C1, L6, P3-2, decoy packet).
// Executed here against arkd's intent canonicalizer + OP_INSPECTINTENTMESSAGE while
// @arkade-os/vm@0.1.0-rc.0 does not yet expose WithIntentMessage.
func TestSignerNegativeReboardAndCanonicalization(t *testing.T) {
	artifacts := loadArtifactsFromWork(t)
	opPriv := privKeyFromByte(11)
	writerPriv := privKeyFromByte(2)
	holderPriv := privKeyFromByte(3)
	keeperAPriv := privKeyFromByte(19)
	keeperBPriv := privKeyFromByte(20)
	strangerPriv := privKeyFromByte(99)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}

	canonical := func(raw string) string {
		t.Helper()
		var m intent.RegisterMessage
		if err := m.Decode(raw); err != nil {
			t.Fatalf("decode register message: %v", err)
		}
		out, err := m.Encode()
		if err != nil {
			t.Fatalf("encode register message: %v", err)
		}
		return out
	}

	cosigner := "03ee" + fmt.Sprintf("%062x", 7)
	validCanon := canonical(`{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["` + cosigner + `"]}`)
	dupCanon := canonical(`{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["` + cosigner + `"],"cosigners_public_keys":["` + cosigner + `","02` + fmt.Sprintf("%064x", 9) + `"]}`)
	caseFoldCanon := canonical(`{"type":"register","onchain_output_indexes":[],"ONCHAIN_OUTPUT_INDEXES":[0],"valid_at":0,"expire_at":0,"cosigners_public_keys":["` + cosigner + `"]}`)
	badMulti := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]}`

	ctrlAsset := makeAssetId(0xaa, 0)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	junkAsset := makeAssetId(0xcc, 0)
	usdAsset := makeAssetId(0xbb, 0)
	dummyAsset := makeAssetId(0x01, 0)

	// 1. SeriesVault.reboard: unsigned, stranger, duplicate-key & case-folded smuggling, and 1-sat short output
	vault := compileArtifact(t, artifacts["SeriesVault"], map[string][]byte{
		"kind": int64Bytes(0), "strike1": int64Bytes(2_500_000), "strike2": int64Bytes(0),
		"expiry": int64Bytes(1_796_310_900),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...), "longAsset.gidx": int64Bytes(1),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...), "shortAsset.gidx": int64Bytes(2),
		"oraclePk": xOnlyPub(privKeyFromByte(12)), "oracleB": xOnlyPub(privKeyFromByte(13)), "oracleC": xOnlyPub(privKeyFromByte(14)),
		"backupPkA": xOnlyPub(privKeyFromByte(15)), "backupPkB": xOnlyPub(privKeyFromByte(16)),
		"keeperPkA": xOnlyPub(keeperAPriv), "keeperPkB": xOnlyPub(keeperBPriv),
		"emergencyDelay": int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	toSpend := dummyOutPoint(40, 0)
	vaultOp := dummyOutPoint(41, 0)
	vPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, vault.pkScript),
		vaultOp: wire.NewTxOut(1_000_000, vault.pkScript),
	}}
	vProof := wire.NewMsgTx(2)
	vProof.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	vProof.AddTxIn(wire.NewTxIn(&vaultOp, nil, nil))
	vProof.AddTxOut(wire.NewTxOut(1_000_000, vault.pkScript))

	vHash := mustArkadeSighash(t, vProof, vPrev, 1, vault.leafScripts["reboard"])
	keeperASig, _ := schnorr.Sign(keeperAPriv, vHash)
	strangerSig, _ := schnorr.Sign(strangerPriv, vHash)
	if err := execArkadeLeaf(t, vault, "reboard", cfg.operatorKey, vProof, 1, vPrev, nil, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected unsigned SeriesVault.reboard to fail (C1)")
	}
	if err := execArkadeLeaf(t, vault, "reboard", cfg.operatorKey, vProof, 1, vPrev, wire.TxWitness{strangerSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected stranger-signed SeriesVault.reboard to fail (C1)")
	}
	if err := execArkadeLeaf(t, vault, "reboard", cfg.operatorKey, vProof, 1, vPrev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(dupCanon)); err == nil {
		t.Fatal("expected duplicate-key cosigner smuggling to fail")
	}
	if err := execArkadeLeaf(t, vault, "reboard", cfg.operatorKey, vProof, 1, vPrev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(caseFoldCanon)); err == nil {
		t.Fatal("expected case-folded ONCHAIN_OUTPUT_INDEXES smuggling to fail")
	}

	shortVault := wire.NewMsgTx(2)
	shortVault.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	shortVault.AddTxIn(wire.NewTxIn(&vaultOp, nil, nil))
	shortVault.AddTxOut(wire.NewTxOut(999_999, vault.pkScript))
	shortSig, _ := schnorr.Sign(keeperAPriv, mustArkadeSighash(t, shortVault, vPrev, 1, vault.leafScripts["reboard"]))
	if err := execArkadeLeaf(t, vault, "reboard", cfg.operatorKey, shortVault, 1, vPrev, wire.TxWitness{shortSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected 1-sat fee deduction from SeriesVault vout 0 to fail")
	}

	// 2. SeriesMint.reboard: decoy asset packet, stranger sig, and multi-cosigner proof
	mint := compileArtifact(t, artifacts["SeriesMint"], map[string][]byte{
		"controlAsset.txid": append([]byte(nil), ctrlAsset.Txid[:]...), "controlAsset.gidx": int64Bytes(0),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...), "longAsset.gidx": int64Bytes(1),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...), "shortAsset.gidx": int64Bytes(2),
		"vaultScript.program": vault.pkScript[2:], "vaultScript.version": int64Bytes(1),
		"expiry": int64Bytes(1_796_310_900),
		"backupPkA": xOnlyPub(privKeyFromByte(15)), "backupPkB": xOnlyPub(privKeyFromByte(16)),
		"keeperPkA": xOnlyPub(keeperAPriv), "keeperPkB": xOnlyPub(keeperBPriv),
		"emergencyDelay": int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	laneOp := dummyOutPoint(42, 0)
	mPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, mint.pkScript),
		laneOp:  wire.NewTxOut(330, mint.pkScript),
	}}
	decoyTx := wire.NewMsgTx(2)
	decoyTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	decoyTx.AddTxIn(wire.NewTxIn(&laneOp, nil, nil))
	decoyTx.AddTxOut(wire.NewTxOut(330, mint.pkScript))
	decoyTx.AddTxOut(makeAssetPacketTxOut(t, asset.Packet{{
		AssetId: &junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}))
	decoySig, _ := schnorr.Sign(keeperAPriv, mustArkadeSighash(t, decoyTx, mPrev, 1, mint.leafScripts["reboard"]))
	if err := execArkadeLeaf(t, mint, "reboard", cfg.operatorKey, decoyTx, 1, mPrev, wire.TxWitness{decoySig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject decoy asset packet")
	}

	goodMintTx := wire.NewMsgTx(2)
	goodMintTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	goodMintTx.AddTxIn(wire.NewTxIn(&laneOp, nil, nil))
	goodMintTx.AddTxOut(wire.NewTxOut(330, mint.pkScript))
	goodMintTx.AddTxOut(makeAssetPacketTxOut(t, asset.Packet{{
		AssetId: &ctrlAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}))
	mHash := mustArkadeSighash(t, goodMintTx, mPrev, 1, mint.leafScripts["reboard"])
	mKeeperSig, _ := schnorr.Sign(keeperAPriv, mHash)
	mStrangerSig, _ := schnorr.Sign(strangerPriv, mHash)
	if err := execArkadeLeaf(t, mint, "reboard", cfg.operatorKey, goodMintTx, 1, mPrev, wire.TxWitness{mStrangerSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject stranger signature")
	}
	if err := execArkadeLeaf(t, mint, "reboard", cfg.operatorKey, goodMintTx, 1, mPrev, wire.TxWitness{mKeeperSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(badMulti)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject multi-cosigner proof")
	}

	// 3. OptionVault.reboard & OrderIntent.reboard: stranger sig + multi-cosigner rejections
	writerScript := p2trScript(xOnlyPub(writerPriv))
	holderScript := p2trScript(xOnlyPub(holderPriv))
	optVault := compileArtifact(t, artifacts["OptionVault"], map[string][]byte{
		"kind": int64Bytes(0), "writerPk": xOnlyPub(writerPriv), "holderPk": xOnlyPub(holderPriv),
		"writerScript.program": writerScript[2:], "writerScript.version": int64Bytes(1),
		"holderScript.program": holderScript[2:], "holderScript.version": int64Bytes(1),
		"strike": int64Bytes(2_500_000), "limit": int64Bytes(0), "collateral": int64Bytes(100_000), "premium": int64Bytes(48_000),
		"expiry": int64Bytes(1_796_310_900), "oraclePk": xOnlyPub(privKeyFromByte(4)), "oracleB": xOnlyPub(privKeyFromByte(5)),
		"oracleC": xOnlyPub(privKeyFromByte(6)), "backupPk": xOnlyPub(privKeyFromByte(7)), "voidAfter": int64Bytes(604_800),
		"fallbackDelay": int64Bytes(exitSequence(testFallbackDelay)), "finalExitDelay": int64Bytes(exitSequence(testFinalExitDelay)),
	}, cfg)
	oOp := dummyOutPoint(43, 0)
	oPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{toSpend: wire.NewTxOut(0, writerScript), oOp: wire.NewTxOut(100_000, optVault.pkScript)}}
	oTx := wire.NewMsgTx(2)
	oTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	oTx.AddTxIn(wire.NewTxIn(&oOp, nil, nil))
	oTx.AddTxOut(wire.NewTxOut(100_000, optVault.pkScript))
	oHash := mustArkadeSighash(t, oTx, oPrev, 1, optVault.leafScripts["reboard"])
	oWriterSig, _ := schnorr.Sign(writerPriv, oHash)
	oStrangerSig, _ := schnorr.Sign(strangerPriv, oHash)
	if err := execArkadeLeaf(t, optVault, "reboard", cfg.operatorKey, oTx, 1, oPrev, wire.TxWitness{oStrangerSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected OptionVault.reboard to reject stranger signature")
	}
	if err := execArkadeLeaf(t, optVault, "reboard", cfg.operatorKey, oTx, 1, oPrev, wire.TxWitness{oWriterSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(badMulti)); err == nil {
		t.Fatal("expected OptionVault.reboard to reject multi-cosigner proof")
	}

	order := compileArtifact(t, artifacts["OrderIntent"], map[string][]byte{
		"userPk": xOnlyPub(holderPriv), "userScript.program": holderScript[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": append([]byte(nil), dummyAsset.Txid[:]...), "inAsset.gidx": int64Bytes(0), "inIsAsset": int64Bytes(0),
		"totalIn": int64Bytes(100_000),
		"outAsset.txid": append([]byte(nil), usdAsset.Txid[:]...), "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(1),
		"minTotalOut": int64Bytes(200_000), "allowPartial": int64Bytes(1), "minFill": int64Bytes(10_000), "deadline": int64Bytes(1_750_000_600),
	}, cfg)
	ordOp := dummyOutPoint(44, 0)
	ordPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{toSpend: wire.NewTxOut(0, holderScript), ordOp: wire.NewTxOut(60_000, order.pkScript)}}
	ordTx := wire.NewMsgTx(2)
	ordTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	ordTx.AddTxIn(wire.NewTxIn(&ordOp, nil, nil))
	ordTx.AddTxOut(wire.NewTxOut(60_000, order.pkScript))
	ordStrangerSig, _ := schnorr.Sign(strangerPriv, mustArkadeSighash(t, ordTx, ordPrev, 1, order.leafScripts["reboard"]))
	if err := execArkadeLeaf(t, order, "reboard", cfg.operatorKey, ordTx, 1, ordPrev, wire.TxWitness{ordStrangerSig.Serialize()}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected OrderIntent.reboard to reject stranger signature")
	}
}

// Bitcoin L1 Tapscript exit leaves (CLTV cancelCltv and CSV 2-of-2 emergencySweep) verified in btcd/txscript.
func TestL1TapscriptExits(t *testing.T) {
	artifacts := loadArtifactsFromWork(t)
	opPriv := privKeyFromByte(11)
	backupAPriv := privKeyFromByte(15)
	backupBPriv := privKeyFromByte(16)
	keeperAPriv := privKeyFromByte(19)
	keeperBPriv := privKeyFromByte(20)
	userPriv := privKeyFromByte(17)
	strangerPriv := privKeyFromByte(21)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}
	userScript := p2trScript(xOnlyPub(userPriv))
	sweepScript := p2trScript(xOnlyPub(backupAPriv))

	ctrlAsset := makeAssetId(0xaa, 0)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	expiry := int64(1_796_310_900)
	deadline := expiry - 3600

	vault := compileArtifact(t, artifacts["SeriesVault"], map[string][]byte{
		"kind": int64Bytes(0), "strike1": int64Bytes(2_500_000), "strike2": int64Bytes(0), "expiry": int64Bytes(expiry),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...), "longAsset.gidx": int64Bytes(1),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...), "shortAsset.gidx": int64Bytes(2),
		"oraclePk": xOnlyPub(privKeyFromByte(12)), "oracleB": xOnlyPub(privKeyFromByte(13)), "oracleC": xOnlyPub(privKeyFromByte(14)),
		"backupPkA": xOnlyPub(backupAPriv), "backupPkB": xOnlyPub(backupBPriv),
		"keeperPkA": xOnlyPub(keeperAPriv), "keeperPkB": xOnlyPub(keeperBPriv),
		"emergencyDelay": int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)
	mint := compileArtifact(t, artifacts["SeriesMint"], map[string][]byte{
		"controlAsset.txid": append([]byte(nil), ctrlAsset.Txid[:]...), "controlAsset.gidx": int64Bytes(0),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...), "longAsset.gidx": int64Bytes(1),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...), "shortAsset.gidx": int64Bytes(2),
		"vaultScript.program": vault.pkScript[2:], "vaultScript.version": int64Bytes(1), "expiry": int64Bytes(expiry),
		"backupPkA": xOnlyPub(backupAPriv), "backupPkB": xOnlyPub(backupBPriv),
		"keeperPkA": xOnlyPub(keeperAPriv), "keeperPkB": xOnlyPub(keeperBPriv),
		"emergencyDelay": int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)
	openIntent := compileArtifact(t, artifacts["SeriesOpenIntent"], map[string][]byte{
		"userPk": xOnlyPub(userPriv), "userScript.program": userScript[2:], "userScript.version": int64Bytes(1),
		"mintScript.program": mint.pkScript[2:], "mintScript.version": int64Bytes(1),
		"vaultScript.program": vault.pkScript[2:], "vaultScript.version": int64Bytes(1),
		"payoutScript.program": userScript[2:], "payoutScript.version": int64Bytes(1),
		"longAsset.txid": append([]byte(nil), longAsset.Txid[:]...), "longAsset.gidx": int64Bytes(1),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...), "shortAsset.gidx": int64Bytes(2),
		"collateral": int64Bytes(50_000), "payoutAmount": int64Bytes(20_000),
		"payoutAsset.txid": make([]byte, 32), "payoutAsset.gidx": int64Bytes(0), "payoutAssetAmount": int64Bytes(0),
		"deadline": int64Bytes(deadline),
	}, cfg)

	signTapLeaf := func(txToSign *wire.MsgTx, leaf []byte, priv *btcec.PrivateKey, prevs map[wire.OutPoint]*wire.TxOut) []byte {
		fetcher := txscript.NewMultiPrevOutFetcher(prevs)
		h, err := txscript.CalcTapscriptSignaturehash(
			txscript.NewTxSigHashes(txToSign, fetcher),
			txscript.SigHashDefault,
			txToSign,
			0,
			fetcher,
			txscript.NewBaseTapLeaf(leaf),
		)
		if err != nil {
			t.Fatalf("tapscript sighash: %v", err)
		}
		sig, err := schnorr.Sign(priv, h)
		if err != nil {
			t.Fatalf("schnorr sign: %v", err)
		}
		return sig.Serialize()
	}

	// 1. SeriesOpenIntent.cancelCltv (CLTV locktime + tweaked operator key)
	opOpen := dummyOutPoint(60, 0)
	cancelTx := wire.NewMsgTx(3)
	cancelTx.LockTime = uint32(deadline)
	cancelIn := wire.NewTxIn(&opOpen, nil, nil)
	cancelIn.Sequence = 0xfffffffe
	cancelTx.AddTxIn(cancelIn)
	cancelTx.AddTxOut(wire.NewTxOut(50_330, userScript))
	cancelPrev := map[wire.OutPoint]*wire.TxOut{opOpen: wire.NewTxOut(50_330, openIntent.pkScript)}
	tweakedOpPriv := arkade.ComputeArkadeScriptPrivateKey(opPriv, arkade.ArkadeScriptHash(openIntent.arkadeScripts["cancelAuto"]))

	earlyCltv := cancelTx.Copy()
	earlyCltv.LockTime = uint32(deadline - 1)
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", earlyCltv, 0, cancelPrev, wire.TxWitness{signTapLeaf(earlyCltv, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrev)}); err == nil {
		t.Fatal("expected cancelCltv to reject nLockTime < deadline")
	}
	disabledCltv := cancelTx.Copy()
	disabledCltv.TxIn[0].Sequence = wire.MaxTxInSequenceNum
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", disabledCltv, 0, cancelPrev, wire.TxWitness{signTapLeaf(disabledCltv, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrev)}); err == nil {
		t.Fatal("expected cancelCltv to reject final sequence")
	}
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", cancelTx, 0, cancelPrev, wire.TxWitness{signTapLeaf(cancelTx, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrev)}); err != nil {
		t.Fatalf("expected cancelCltv to pass at deadline: %v", err)
	}

	// 2. SeriesVault + SeriesMint 2-of-2 guardian emergencySweep CSV delay + multisig
	for _, tc := range []struct {
		name     string
		contract compiledContract
		amount   int64
	}{
		{"SeriesVault", vault, 100_000},
		{"SeriesMint", mint, 330},
	} {
		t.Run("emergencySweep_"+tc.name, func(t *testing.T) {
			opSweep := dummyOutPoint(70, 0)
			sweepTx := wire.NewMsgTx(3)
			in := wire.NewTxIn(&opSweep, nil, nil)
			in.Sequence = uint32(exitSequence(testEmergencyDelay))
			sweepTx.AddTxIn(in)
			sweepTx.AddTxOut(wire.NewTxOut(tc.amount, sweepScript))
			prevMap := map[wire.OutPoint]*wire.TxOut{opSweep: wire.NewTxOut(tc.amount, tc.contract.pkScript)}
			leaf := tc.contract.leafScripts["emergencySweep"]

			earlySweep := sweepTx.Copy()
			earlySweep.TxIn[0].Sequence = uint32(exitSequence(testEmergencyDelay) - 1)
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", earlySweep, 0, prevMap, wire.TxWitness{signTapLeaf(earlySweep, leaf, backupBPriv, prevMap), signTapLeaf(earlySweep, leaf, backupAPriv, prevMap)}); err == nil {
				t.Fatalf("%s emergencySweep must reject sequence below emergencyDelay", tc.name)
			}
			sigA := signTapLeaf(sweepTx, leaf, backupAPriv, prevMap)
			sigB := signTapLeaf(sweepTx, leaf, backupBPriv, prevMap)
			sigStranger := signTapLeaf(sweepTx, leaf, strangerPriv, prevMap)
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{sigStranger, sigA}); err == nil {
				t.Fatalf("%s emergencySweep must reject stranger signature", tc.name)
			}
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{{}, sigA}); err == nil {
				t.Fatalf("%s emergencySweep must reject single guardian signature", tc.name)
			}
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{sigB, sigA}); err != nil {
				t.Fatalf("%s emergencySweep failed: %v", tc.name, err)
			}
		})
	}
}
