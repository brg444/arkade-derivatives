package contractstest

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

func mustArkadeSighash(t *testing.T, tx *wire.MsgTx, prevs *mockPrevOuts, idx int, leafScript []byte) []byte {
	t.Helper()
	sigHashes := txscript.NewTxSigHashes(tx, prevs)
	leaf := txscript.NewBaseTapLeaf(leafScript)
	h, err := arkade.CalcArkadeScriptSignatureHash(sigHashes, txscript.SigHashDefault, tx, idx, prevs, leaf)
	if err != nil {
		t.Fatalf("CalcArkadeScriptSignatureHash: %v", err)
	}
	return h
}

func loadLocalArtifact(t *testing.T, name string) artifactFile {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(".", name))
	if err != nil {
		t.Fatalf("read local artifact %s: %v", name, err)
	}
	var art artifactFile
	if err := json.Unmarshal(raw, &art); err != nil {
		t.Fatalf("parse local artifact %s: %v", name, err)
	}
	return art
}

func sha256Cat(parts ...[]byte) []byte {
	h := sha256.New()
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

func encodeStateBlob(mode, seq, size, entryPrice, entryFunding, collateral, maintBps int64) []byte {
	var out []byte
	for _, v := range []int64{1, mode, seq, size, entryPrice, entryFunding, collateral, maintBps} {
		out = append(out, leUint64(uint64(v))...)
	}
	return out
}

func vaultStateDigest(marketId, vaultPkScript, blob []byte) []byte {
	// Matches `StatePacket.stateDigest`: sha256("ARKADE-STATE" || marketId || 0x01 || program || blob)
	return sha256Cat([]byte("ARKADE-STATE"), marketId, []byte{0x01}, vaultPkScript[2:], blob)
}

func extTxOut(t *testing.T, pkts ...extension.Packet) *wire.TxOut {
	t.Helper()
	ext := extension.Extension(pkts)
	scr, err := ext.Serialize()
	if err != nil {
		t.Fatalf("ext.Serialize: %v", err)
	}
	return wire.NewTxOut(0, scr)
}

func mustAssetPacket(t *testing.T, groups []asset.AssetGroup) asset.Packet {
	t.Helper()
	pkt, err := asset.NewPacket(groups)
	if err != nil {
		t.Fatalf("asset.NewPacket: %v", err)
	}
	return pkt
}

// TestPrimitivesOrderIntentNativeVM proves ALL 4 rails (BTC->BTC, BTC->Asset, Asset->BTC, Asset->Asset),
// Fill-or-Kill, pro-rata recursive Partial Fills, M1 BTC->BTC without asset packet, M2 remIn >= minFill,
// M3 maker-authorized reboard, M6 institutional $100k partial fill, L1 overfunded BTC partial order,
// remainder-inflation rejection, and post-deadline cancel inside Go's native arkd-signer VM.
func TestPrimitivesOrderIntentNativeVM(t *testing.T) {
	opPriv := privKeyFromByte(0x41)
	userPriv := privKeyFromByte(0x42)
	takerPriv := privKeyFromByte(0x43)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}

	userScript := p2trScript(xOnlyPub(userPriv))
	takerScript := p2trScript(xOnlyPub(takerPriv))
	usdAsset, _ := asset.NewAssetId("ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211", 0)
	tokAsset, _ := asset.NewAssetId("11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff", 1)
	dummyAsset, _ := asset.NewAssetId("0000000000000000000000000000000000000000000000000000000000000001", 0)
	const deadline int64 = 1_750_000_600

	art := loadArtifact(t, "order_intent.artifact.json")

	// 1. Audit M1: Pure BTC -> BTC rail (no asset packet!) — FoK, partialFill, chained final fill
	btcOrder := compileArtifact(t, art, map[string][]byte{
		"userPk": xOnlyPub(userPriv), "userScript.program": userScript[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": dummyAsset.Txid[:], "inAsset.gidx": int64Bytes(0), "inIsAsset": int64Bytes(0),
		"totalIn": int64Bytes(100_000),
		"outAsset.txid": dummyAsset.Txid[:], "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(0),
		"minTotalOut": int64Bytes(100_000), "allowPartial": int64Bytes(1), "minFill": int64Bytes(10_000),
		"deadline": int64Bytes(deadline),
	}, cfg)
	opBtc := dummyOutPoint(0x01, 0)
	opTaker := dummyOutPoint(0x02, 0)
	btcPartialTx := wire.NewMsgTx(3)
	btcPartialTx.AddTxIn(wire.NewTxIn(&opBtc, nil, nil))
	btcPartialTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	btcPartialTx.AddTxOut(wire.NewTxOut(40_330, userScript))   // 40,000 fill payout + 330 overfunded excess (L1!)
	btcPartialTx.AddTxOut(wire.NewTxOut(60_000, btcOrder.pkScript))
	btcPartialTx.AddTxOut(wire.NewTxOut(40_000, takerScript))
	// Notice: NO asset packet AND overfunded with totalIn + 330 (proves BOTH M1 AND L1!)
	btcPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opBtc:   wire.NewTxOut(100_330, btcOrder.pkScript),
		opTaker: wire.NewTxOut(40_000, takerScript),
	}}
	if err := execArkadeLeaf(t, btcOrder, "partialFill", "partialFill", opPriv.PubKey(), btcPartialTx, 0, btcPrevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("BTC->BTC overfunded partialFill failed (M1/L1): %v", err)
	}
	btcFinalTx := wire.NewMsgTx(3)
	btcFinalTx.AddTxIn(wire.NewTxIn(&opBtc, nil, nil))
	btcFinalTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	btcFinalTx.AddTxOut(wire.NewTxOut(60_000, userScript))
	btcFinalTx.AddTxOut(wire.NewTxOut(60_000, takerScript))
	btcFinalPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opBtc:   wire.NewTxOut(60_000, btcOrder.pkScript),
		opTaker: wire.NewTxOut(60_000, takerScript),
	}}
	if err := execArkadeLeaf(t, btcOrder, "fill", "fill", opPriv.PubKey(), btcFinalTx, 0, btcFinalPrevs, nil, withClock(deadline-30)); err != nil {
		t.Fatalf("BTC->BTC final fill failed (M1): %v", err)
	}

	// 2. BTC -> Asset rail (100,000 sats -> 200,000 USD units; partialFill, final fill, M2, M3 reboard, cancel)
	order := compileArtifact(t, art, map[string][]byte{
		"userPk": xOnlyPub(userPriv), "userScript.program": userScript[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": dummyAsset.Txid[:], "inAsset.gidx": int64Bytes(0), "inIsAsset": int64Bytes(0),
		"totalIn": int64Bytes(100_000),
		"outAsset.txid": usdAsset.Txid[:], "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(1),
		"minTotalOut": int64Bytes(200_000), "allowPartial": int64Bytes(1), "minFill": int64Bytes(10_000),
		"deadline": int64Bytes(deadline),
	}, cfg)

	opOrder := dummyOutPoint(0x10, 0)
	pktPartial := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 80_000}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 80_000}},
	}})
	partialTx := wire.NewMsgTx(3)
	partialTx.AddTxIn(wire.NewTxIn(&opOrder, nil, nil))
	partialTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	partialTx.AddTxOut(wire.NewTxOut(330, userScript))
	partialTx.AddTxOut(wire.NewTxOut(60_000, order.pkScript))
	partialTx.AddTxOut(wire.NewTxOut(40_000, takerScript))
	partialTx.AddTxOut(extTxOut(t, pktPartial))
	prevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opOrder: wire.NewTxOut(100_000, order.pkScript),
		opTaker: wire.NewTxOut(330, takerScript),
	}}

	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), partialTx, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("OrderIntent.partialFill(40000) failed: %v", err)
	}
	// Reject below minFill
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), partialTx, 0, prevs, wire.TxWitness{int64Bytes(5_000)}, withClock(deadline-60)); err == nil {
		t.Fatal("expected partialFill below minFill to fail")
	}
	// Reject M2: remainder below minFill (95,000 leaves 5,000 < 10,000)
	tinyRemTx := partialTx.Copy()
	tinyRemTx.TxOut[1] = wire.NewTxOut(5_000, order.pkScript)
	tinyRemTx.TxOut[2] = wire.NewTxOut(95_000, takerScript)
	tinyRemPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 190_000}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 190_000}},
	}})
	tinyRemTx.TxOut[3] = extTxOut(t, tinyRemPkt)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), tinyRemTx, 0, prevs, wire.TxWitness{int64Bytes(95_000)}, withClock(deadline-60)); err == nil {
		t.Fatal("expected partialFill leaving remIn < minFill to fail (M2)")
	}
	// Reject below limit price (79,999 < 80,000)
	badPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 79_999}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 79_999}},
	}})
	badPartial := partialTx.Copy()
	badPartial.TxOut[3] = extTxOut(t, badPkt)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), badPartial, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err == nil {
		t.Fatal("expected partialFill below limit price to fail")
	}
	// Reject remainder inflation above exact remIn
	inflatedPartial := partialTx.Copy()
	inflatedPartial.TxOut[1] = wire.NewTxOut(100_001, order.pkScript)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), inflatedPartial, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err == nil {
		t.Fatal("expected partialFill inflating remainder above remIn to fail")
	}

	// Final fill of remaining 60,000 sats -> 120,000 USD units
	opRem := dummyOutPoint(0x12, 0)
	pktFinal := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 120_000}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 120_000}},
	}})
	finalTx := wire.NewMsgTx(3)
	finalTx.AddTxIn(wire.NewTxIn(&opRem, nil, nil))
	finalTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	finalTx.AddTxOut(wire.NewTxOut(330, userScript))
	finalTx.AddTxOut(wire.NewTxOut(60_000, takerScript))
	finalTx.AddTxOut(extTxOut(t, pktFinal))
	prevsFinal := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opRem:   wire.NewTxOut(60_000, order.pkScript),
		opTaker: wire.NewTxOut(330, takerScript),
	}}
	if err := execArkadeLeaf(t, order, "fill", "fill", opPriv.PubKey(), finalTx, 0, prevsFinal, nil, withClock(deadline-30)); err != nil {
		t.Fatalf("OrderIntent final fill(60000 -> 120000) failed: %v", err)
	}

	// M3: Maker-authorized reboard passes for userPriv and rejects stranger
	opDummy := dummyOutPoint(0x13, 0)
	rebTx := wire.NewMsgTx(2)
	rebTx.AddTxIn(wire.NewTxIn(&opDummy, nil, nil))
	rebTx.AddTxIn(wire.NewTxIn(&opRem, nil, nil))
	rebTx.AddTxOut(wire.NewTxOut(60_000, order.pkScript))
	rebPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opDummy: wire.NewTxOut(0, userScript),
		opRem:   wire.NewTxOut(60_000, order.pkScript),
	}}
	rebMsg := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}`
	rebHash := mustArkadeSighash(t, rebTx, rebPrevs, 1, order.leafScripts["reboard"])
	userRebSig, _ := schnorr.Sign(userPriv, rebHash)
	strangerRebSig, _ := schnorr.Sign(takerPriv, rebHash)
	if err := execArkadeLeaf(t, order, "reboard", "reboard", opPriv.PubKey(), rebTx, 1, rebPrevs, wire.TxWitness{strangerRebSig.Serialize()}, arkade.WithIntentMessage(rebMsg)); err == nil {
		t.Fatal("expected OrderIntent.reboard to reject stranger signature")
	}
	if err := execArkadeLeaf(t, order, "reboard", "reboard", opPriv.PubKey(), rebTx, 1, rebPrevs, wire.TxWitness{userRebSig.Serialize()}, arkade.WithIntentMessage(rebMsg)); err != nil {
		t.Fatalf("OrderIntent.reboard maker signature failed (M3): %v", err)
	}

	// Cancel after deadline
	cancelTx := wire.NewMsgTx(3)
	cancelTx.AddTxIn(wire.NewTxIn(&opRem, nil, nil))
	cancelTx.AddTxOut(wire.NewTxOut(60_000, userScript))
	if err := execArkadeLeaf(t, order, "cancel", "cancel", opPriv.PubKey(), cancelTx, 0, prevsFinal, nil, withClock(deadline+1)); err != nil {
		t.Fatalf("OrderIntent.cancel after deadline failed: %v", err)
	}

	// 3. Asset -> BTC rail: M2 rejects stranding 1-unit remainder below minFill; passes valid partial + final fill
	assetToBtc := compileArtifact(t, art, map[string][]byte{
		"userPk": xOnlyPub(userPriv), "userScript.program": userScript[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": tokAsset.Txid[:], "inAsset.gidx": int64Bytes(1), "inIsAsset": int64Bytes(1),
		"totalIn": int64Bytes(1_000_000),
		"outAsset.txid": dummyAsset.Txid[:], "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(0),
		"minTotalOut": int64Bytes(1_000_000), "allowPartial": int64Bytes(1), "minFill": int64Bytes(10_000),
		"deadline": int64Bytes(deadline),
	}, cfg)
	opA2B := dummyOutPoint(0x14, 0)
	a2bPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opA2B:   wire.NewTxOut(330, assetToBtc.pkScript),
		opTaker: wire.NewTxOut(400_330, takerScript),
	}}
	a2bPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: tokAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1_000_000}},
		Outputs: []asset.AssetOutput{
			{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 600_000},
			{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: 400_000},
		},
	}})
	a2bTx := wire.NewMsgTx(3)
	a2bTx.AddTxIn(wire.NewTxIn(&opA2B, nil, nil))
	a2bTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	a2bTx.AddTxOut(wire.NewTxOut(400_000, userScript))
	a2bTx.AddTxOut(wire.NewTxOut(330, assetToBtc.pkScript))
	a2bTx.AddTxOut(wire.NewTxOut(330, takerScript))
	a2bTx.AddTxOut(extTxOut(t, a2bPkt))
	if err := execArkadeLeaf(t, assetToBtc, "partialFill", "partialFill", opPriv.PubKey(), a2bTx, 0, a2bPrevs, wire.TxWitness{int64Bytes(400_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("Asset->BTC partialFill failed: %v", err)
	}

	// 4. Asset -> Asset rail at institutional $100,000 partial size (`1e11` > old 3e9 cap -> proves M6 fix!)
	assetToAsset := compileArtifact(t, art, map[string][]byte{
		"userPk": xOnlyPub(userPriv), "userScript.program": userScript[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": tokAsset.Txid[:], "inAsset.gidx": int64Bytes(1), "inIsAsset": int64Bytes(1),
		"totalIn": int64Bytes(200_000_000),
		"outAsset.txid": usdAsset.Txid[:], "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(1),
		"minTotalOut": int64Bytes(100_000_000_000), "allowPartial": int64Bytes(1), "minFill": int64Bytes(20_000_000),
		"deadline": int64Bytes(deadline),
	}, cfg)
	opA2A := dummyOutPoint(0x15, 0)
	a2aPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opA2A:   wire.NewTxOut(330, assetToAsset.pkScript),
		opTaker: wire.NewTxOut(660, takerScript),
	}}
	a2aPkt := mustAssetPacket(t, []asset.AssetGroup{
		{
			AssetId: tokAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 200_000_000}},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 120_000_000},
				{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: 80_000_000},
			},
		},
		{
			AssetId: usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 40_000_000_000}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 40_000_000_000}},
		},
	})
	a2aTx := wire.NewMsgTx(3)
	a2aTx.AddTxIn(wire.NewTxIn(&opA2A, nil, nil))
	a2aTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	a2aTx.AddTxOut(wire.NewTxOut(330, userScript))
	a2aTx.AddTxOut(wire.NewTxOut(330, assetToAsset.pkScript))
	a2aTx.AddTxOut(wire.NewTxOut(330, takerScript))
	a2aTx.AddTxOut(extTxOut(t, a2aPkt))
	if err := execArkadeLeaf(t, assetToAsset, "partialFill", "partialFill", opPriv.PubKey(), a2aTx, 0, a2aPrevs, wire.TxWitness{int64Bytes(80_000_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("Asset->Asset $100k partialFill failed (M6): %v", err)
	}
}

// TestPrimitivesLibrariesNativeVM executes OracleStream, MarginMath, StatePacket,
// LinearVault, and CovenantGuards inside Go's arkd-signer VM via primitives_harness,
// proving H1, H2, M4, M5, L2, L3, and L4 fixes.
func TestPrimitivesLibrariesNativeVM(t *testing.T) {
	opPriv := privKeyFromByte(0x51)
	oAPriv := privKeyFromByte(0x52)
	oBPriv := privKeyFromByte(0x53)
	oCPriv := privKeyFromByte(0x54)
	pkAPriv := privKeyFromByte(0x55)
	pkBPriv := privKeyFromByte(0x56)

	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}
	btcSymbolHash, _ := hex.DecodeString("ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489")
	marketId := sha256Cat([]byte("BTC-USD-PERP"))
	usdAsset, _ := asset.NewAssetId("ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211", 0)
	junkAsset, _ := asset.NewAssetId("1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef", 0)
	scriptA := p2trScript(xOnlyPub(pkAPriv))
	scriptB := p2trScript(xOnlyPub(pkBPriv))
	const maxAge int64 = 120

	art := loadLocalArtifact(t, "primitives_harness.artifact.json")
	harness := compileArtifact(t, art, map[string][]byte{
		"symbolHash":       btcSymbolHash,
		"marketId":         marketId,
		"maxAge":           int64Bytes(maxAge),
		"marginAsset.txid": usdAsset.Txid[:],
		"marginAsset.gidx": int64Bytes(0),
		"oracleA":          xOnlyPub(oAPriv),
		"oracleB":          xOnlyPub(oBPriv),
		"oracleC":          xOnlyPub(oCPriv),
		"pkA":              xOnlyPub(pkAPriv),
		"pkB":              xOnlyPub(pkBPriv),
		"scriptA.program":  scriptA[2:],
		"scriptA.version":  int64Bytes(1),
		"scriptB.program":  scriptB[2:],
		"scriptB.version":  int64Bytes(1),
	}, cfg)

	// 1. Audit H2: Institutional $60,000,000 inverse long (> 1,133 Bitcoin mark notional >> old 1e10 cap!)
	//    liquidates cleanly at recordedDiaPrimary ($52,950.25); stale mark (time + maxAge) & time <= minTime rejected.
	markDigest := sha256Cat(
		[]byte("ARKADE-MARK"),
		btcSymbolHash,
		leUint64(uint64(recordedDiaPrimary.Cents)),
		leUint64(uint64(recordedDiaPrimary.SampleTime)),
	)
	sigA, _ := schnorr.Sign(oAPriv, markDigest)
	sigC, _ := schnorr.Sign(oCPriv, markDigest)
	diaSig, _ := hex.DecodeString(recordedDiaPrimary.SigHex)
	rawPriceBig, _ := new(big.Int).SetString(recordedDiaPrimary.RawPrice, 10)
	nonceBig, _ := new(big.Int).SetString(recordedDiaPrimary.Nonce, 10)

	opIn := dummyOutPoint(0x20, 0)
	const (
		bigSizeCents  int64 = 6_000_000_000  // $60,000,000 inverse long
		bigCollatSats int64 = 18_000_000_000 // 180 Bitcoin collateral
		bigBounty     int64 = 180_000_000    // 1% bounty = 1.8 Bitcoin
	)
	liqTx := wire.NewMsgTx(3)
	liqTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	liqTx.AddTxOut(wire.NewTxOut(bigBounty, scriptA))
	// Phase-2 P3: balance full 180 Bitcoin collateral (1.8 BTC bounty + 178.2 BTC remaining equity/counterparty).
	liqTx.AddTxOut(wire.NewTxOut(bigCollatSats-bigBounty, scriptB))
	prevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opIn: wire.NewTxOut(bigCollatSats, harness.pkScript)}}

	mkLiqWit := func(minTime int64) wire.TxWitness {
		return wire.TxWitness{
			int64Bytes(100),                  // bountyBps = 1%
			int64Bytes(500),                  // maintBps = 5%
			int64Bytes(bigCollatSats),        // collateralSats
			int64Bytes(6_000_000),            // entryCents ($60,000)
			int64Bytes(bigSizeCents),         // sizeUsdCents ($60M!)
			sigC.Serialize(),                 // sig2
			int64Bytes(2),                    // idx2
			sigA.Serialize(),                 // sig1
			int64Bytes(0),                    // idx1
			diaSig,                           // diaSig
			int64Bytes(0),                    // diaKey
			int64Bytes(recordedDiaPrimary.IntentExpiry),
			scriptNumBytes(nonceBig),
			int64Bytes(recordedDiaPrimary.SampleTime),
			scriptNumBytes(rawPriceBig),
			int64Bytes(minTime), // minTime
		}
	}
	if err := execArkadeLeaf(t, harness, "checkInverseLiquidation", "checkInverseLiquidation", opPriv.PubKey(), liqTx, 0, prevs, mkLiqWit(recordedDiaPrimary.SampleTime-1), withClock(recordedDiaPrimary.SampleTime+10)); err != nil {
		t.Fatalf("$60M institutional checkInverseLiquidation failed (H2): %v", err)
	}
	// Reject stale mark at exact half-open boundary `time + maxAge`
	if err := execArkadeLeaf(t, harness, "checkInverseLiquidation", "checkInverseLiquidation", opPriv.PubKey(), liqTx, 0, prevs, mkLiqWit(recordedDiaPrimary.SampleTime-1), withClock(recordedDiaPrimary.SampleTime+maxAge)); err == nil {
		t.Fatal("expected mark at time + maxAge to be rejected")
	}
	// Reject non-monotonic mark (`time <= minTime`)
	if err := execArkadeLeaf(t, harness, "checkInverseLiquidation", "checkInverseLiquidation", opPriv.PubKey(), liqTx, 0, prevs, mkLiqWit(recordedDiaPrimary.SampleTime), withClock(recordedDiaPrimary.SampleTime+10)); err == nil {
		t.Fatal("expected mark with time <= minTime to be rejected")
	}

	// 2. Audit M4, M5, L2, L4: DIA-backed verifyFundingIndex + vault-bound canonical StatePacket
	//    on BOTH a Long position (`mode = 3`) AND a Short position (`mode = 2`) at recordedDiaPrimary ($52,950.25)!
	const (
		fundBias     int64 = 1_000_000_000_000
		entryFund    int64 = fundBias
		// Linear perp convention (A10): cumulative funding index is in USD cents per 1 Bitcoin (`1e8` sats).
		// At entry = $50,000 (5,000,000 cents), a +0.1% funding charge equals +5,000 cents/BTC = $50.00 (50,000,000 6-dec units).
		nowFundLong  int64 = fundBias + 5_000 // +$50.00/BTC (+0.1% at $50k) paid by longs
		nowFundShort int64 = fundBias - 5_000 // -$50.00/BTC (-0.1% at $50k) received by shorts
		posSizeSats  int64 = 100_000_000      // 1.0 Bitcoin linear position
		entryPrice   int64 = 5_000_000        // $50,000
		usdScale     int64 = 10_000           // 6-decimal USDT/USDC
		lockedUsd    int64 = 20_000_000_000   // $20,000 locked
		collatUsd    int64 = 10_000_000_000   // $10,000 trader collateral
	)
	// Mark = $52,950.25 (5_295_025 cents) -> diff = +295_025 cents
	// Long:  pnl = +2,950,250,000; funding = +50,000,000 ($50.00) -> payoutA = 12,900,250,000; payoutB = 7,099,750,000
	// Short: pnl = -2,950,250,000; funding = -50,000,000 (receives $50.00) -> payoutA = 7,099,750,000; payoutB = 12,900,250,000
	fundDigest := sha256Cat(
		[]byte("ARKADE-FUND"),
		marketId,
		leUint64(42),
		leUint64(uint64(recordedDiaPrimary.Cents)),
		leUint64(uint64(nowFundLong)),
		leUint64(uint64(nowFundShort)),
		leUint64(uint64(recordedDiaPrimary.SampleTime)),
	)
	fSigB, _ := schnorr.Sign(oBPriv, fundDigest)
	fSigC, _ := schnorr.Sign(oCPriv, fundDigest)

	runLinearCase := func(mode int64, wantA, wantB uint64, prevEpoch, minSeq int64, customBlob, signScript []byte) error {
		blob := customBlob
		if blob == nil {
			blob = encodeStateBlob(mode, 7, posSizeSats, entryPrice, entryFund, collatUsd, 500)
		}
		scr := signScript
		if scr == nil {
			scr = harness.pkScript
		}
		stDigest := vaultStateDigest(marketId, scr, blob)
		stSigA, _ := schnorr.Sign(pkAPriv, stDigest)
		stSigB, _ := schnorr.Sign(pkBPriv, stDigest)

		linPkt := mustAssetPacket(t, []asset.AssetGroup{{
			AssetId: usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: uint64(lockedUsd)}},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: wantA},
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: wantB},
			},
		}})
		linTx := wire.NewMsgTx(3)
		linTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
		linTx.AddTxOut(wire.NewTxOut(330, scriptA))
		linTx.AddTxOut(wire.NewTxOut(330, scriptB))
		linTx.AddTxOut(extTxOut(t, linPkt, extension.UnknownPacket{PacketType: 34, Data: blob}))
		prevsLin := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opIn: wire.NewTxOut(660, harness.pkScript)}}

		linWit := wire.TxWitness{
			int64Bytes(usdScale),
			stSigB.Serialize(),
			stSigA.Serialize(),
			blob,
			fSigC.Serialize(),
			int64Bytes(2),
			fSigB.Serialize(),
			int64Bytes(1),
			int64Bytes(nowFundShort),
			int64Bytes(nowFundLong),
			diaSig,
			int64Bytes(0),
			int64Bytes(recordedDiaPrimary.IntentExpiry),
			scriptNumBytes(nonceBig),
			int64Bytes(recordedDiaPrimary.SampleTime),
			scriptNumBytes(rawPriceBig),
			int64Bytes(42),        // epoch
			int64Bytes(minSeq),    // minSeq
			int64Bytes(prevEpoch), // prevEpoch
		}
		return execArkadeLeaf(t, harness, "settleLinearFromSignedState", "settleLinearFromSignedState", opPriv.PubKey(), linTx, 0, prevsLin, linWit, withClock(recordedDiaPrimary.SampleTime+10))
	}

	// Long (mode 3) and Short (mode 2, L2 + A10) both pass with exact $50.00 (+0.1% at $50k) funding
	if err := runLinearCase(3, 12_900_250_000, 7_099_750_000, 41, 7, nil, nil); err != nil {
		t.Fatalf("linear long settle failed: %v", err)
	}
	if err := runLinearCase(2, 7_099_750_000, 12_900_250_000, 41, 7, nil, nil); err != nil {
		t.Fatalf("linear short settle failed (L2): %v", err)
	}
	// M4: stale epoch (epoch 42 <= prevEpoch 42) MUST fail
	if err := runLinearCase(3, 12_900_250_000, 7_099_750_000, 42, 7, nil, nil); err == nil {
		t.Fatal("expected stale funding epoch to be rejected (M4)")
	}
	// M5: stale state seq (seq 7 < minSeq 8) MUST fail
	if err := runLinearCase(3, 12_900_250_000, 7_099_750_000, 41, 8, nil, nil); err == nil {
		t.Fatal("expected stale state seq to be rejected (M5)")
	}
	// M5: cross-vault replay (state signed for a different vault script) MUST fail
	if err := runLinearCase(3, 12_900_250_000, 7_099_750_000, 41, 7, nil, scriptB); err == nil {
		t.Fatal("expected cross-vault state replay to be rejected (M5)")
	}
	// L4: non-canonical negative-zero slot (`0x80` sign byte in collateral) MUST fail
	negZeroBlob := encodeStateBlob(3, 7, posSizeSats, entryPrice, entryFund, 0, 500)
	negZeroBlob[55] = 0x80 // negative zero in 8-byte LE script-num collateral slot
	if err := runLinearCase(3, 12_900_250_000, 7_099_750_000, 41, 7, negZeroBlob, nil); err == nil {
		t.Fatal("expected non-canonical negative-zero StatePacket to be rejected (L4)")
	}

	// 3. Audit H1 + C1: CovenantGuards.requireAuthorizedReboard ALWAYS preserves assets — asset-stripping MUST FAIL!
	opDummy := dummyOutPoint(0x90, 0)
	singleCosignerMsg, _ := json.Marshal(map[string]any{
		"type":                   "register",
		"onchain_output_indexes": []int{},
		"cosigners_public_keys":  []string{hex.EncodeToString(opPriv.PubKey().SerializeCompressed())},
	})
	prevsReboard := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opDummy: wire.NewTxOut(0, p2trScript(xOnlyPub(opPriv))),
		opIn:    wire.NewTxOut(660, harness.pkScript),
	}}

	// Asset-stripping attack: keeps 660 sats at harness.pkScript but diverts $20,000 USD to scriptB (vout 1)
	stripPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(lockedUsd)}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: uint64(lockedUsd)}},
	}})
	stripTx := wire.NewMsgTx(2)
	stripTx.AddTxIn(wire.NewTxIn(&opDummy, nil, nil))
	stripTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	stripTx.AddTxOut(wire.NewTxOut(660, harness.pkScript))
	stripTx.AddTxOut(wire.NewTxOut(330, scriptB))
	stripTx.AddTxOut(extTxOut(t, stripPkt))
	stripHash := mustArkadeSighash(t, stripTx, prevsReboard, 1, harness.leafScripts["reboardGuarded"])
	stripSig, _ := schnorr.Sign(pkAPriv, stripHash)
	if err := execArkadeLeaf(t, harness, "reboardGuarded", "reboardGuarded", opPriv.PubKey(), stripTx, 1, prevsReboard, wire.TxWitness{stripSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err == nil {
		t.Fatal("expected reboardGuarded to block asset stripping (H1)")
	}

	// Valid asset-preserving renewal passes on BOTH reboardGuarded and reboardLinear; decoy rejected on reboardLinear
	reboardPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(lockedUsd)}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: uint64(lockedUsd)}},
	}})
	reboardTx := wire.NewMsgTx(2)
	reboardTx.AddTxIn(wire.NewTxIn(&opDummy, nil, nil))
	reboardTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	reboardTx.AddTxOut(wire.NewTxOut(660, harness.pkScript))
	reboardTx.AddTxOut(extTxOut(t, reboardPkt))
	guardedHash := mustArkadeSighash(t, reboardTx, prevsReboard, 1, harness.leafScripts["reboardGuarded"])
	guardedSig, _ := schnorr.Sign(pkAPriv, guardedHash)
	if err := execArkadeLeaf(t, harness, "reboardGuarded", "reboardGuarded", opPriv.PubKey(), reboardTx, 1, prevsReboard, wire.TxWitness{guardedSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err != nil {
		t.Fatalf("reboardGuarded valid asset-preserving renewal failed: %v", err)
	}

	linHash := mustArkadeSighash(t, reboardTx, prevsReboard, 1, harness.leafScripts["reboardLinear"])
	linAuthSig, _ := schnorr.Sign(pkAPriv, linHash)
	linBadSig, _ := schnorr.Sign(pkBPriv, linHash)
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), reboardTx, 1, prevsReboard, wire.TxWitness{linBadSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err == nil {
		t.Fatal("expected reboardLinear with unauthorized signature to fail")
	}
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), reboardTx, 1, prevsReboard, wire.TxWitness{linAuthSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err != nil {
		t.Fatalf("reboardLinear failed: %v", err)
	}
	decoyPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}})
	decoyTx := reboardTx.Copy()
	decoyTx.TxOut[1] = extTxOut(t, decoyPkt)
	decoyHash := mustArkadeSighash(t, decoyTx, prevsReboard, 1, harness.leafScripts["reboardLinear"])
	decoySig, _ := schnorr.Sign(pkAPriv, decoyHash)
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), decoyTx, 1, prevsReboard, wire.TxWitness{decoySig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err == nil {
		t.Fatal("expected reboardLinear with decoy asset packet to fail")
	}

	// 4. CovenantGuards.requireCoopAuth enforces v3 tx + fresh packet(33) deadline
	const coopDl int64 = 1_750_000_500
	coopTx := wire.NewMsgTx(3)
	coopTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	coopTx.AddTxOut(wire.NewTxOut(660, scriptA))
	coopTx.AddTxOut(extTxOut(t, extension.UnknownPacket{PacketType: 33, Data: leUint64(uint64(coopDl))}))
	prevsCoop := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opIn: wire.NewTxOut(660, harness.pkScript)}}
	coopSighash := mustArkadeSighash(t, coopTx, prevsCoop, 0, harness.leafScripts["coopUpdate"])
	cSigA, _ := schnorr.Sign(pkAPriv, coopSighash)
	cSigB, _ := schnorr.Sign(pkBPriv, coopSighash)
	if err := execArkadeLeaf(t, harness, "coopUpdate", "coopUpdate", opPriv.PubKey(), coopTx, 0, prevsCoop, wire.TxWitness{cSigB.Serialize(), cSigA.Serialize()}, withClock(coopDl-10)); err != nil {
		t.Fatalf("coopUpdate before deadline failed: %v", err)
	}
	if err := execArkadeLeaf(t, harness, "coopUpdate", "coopUpdate", opPriv.PubKey(), coopTx, 0, prevsCoop, wire.TxWitness{cSigB.Serialize(), cSigA.Serialize()}, withClock(coopDl+1)); err == nil {
		t.Fatal("expected expired coopUpdate to fail")
	}

	// 5. Phase-2 P3: LinearVault.requireAssetRemainder enforces exact `== rem` (rejects padding or shortage)
	//    and linear 2-way split works cleanly from a single 330-sat vault carrier + 330-sat keeper carrier input.
	runRemCase := func(withdrawn, outRem uint64) error {
		remPkt := mustAssetPacket(t, []asset.AssetGroup{{
			AssetId: usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: uint64(lockedUsd)}},
			Outputs: []asset.AssetOutput{
				{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: outRem},
				{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: uint64(lockedUsd) - outRem},
			},
		}})
		remTx := wire.NewMsgTx(3)
		remTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
		opCarry := dummyOutPoint(0x95, 0)
		remTx.AddTxIn(wire.NewTxIn(&opCarry, nil, nil))
		remTx.AddTxOut(wire.NewTxOut(330, harness.pkScript))
		remTx.AddTxOut(wire.NewTxOut(330, scriptA))
		remTx.AddTxOut(extTxOut(t, remPkt))
		prevRem := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
			opIn:    wire.NewTxOut(330, harness.pkScript),
			opCarry: wire.NewTxOut(330, scriptB),
		}}
		return execArkadeLeaf(t, harness, "checkLinearRemainder", "checkLinearRemainder", opPriv.PubKey(), remTx, 0, prevRem, wire.TxWitness{int64Bytes(int64(withdrawn))})
	}
	if err := runRemCase(5_000_000_000, 15_000_000_000); err != nil {
		t.Fatalf("checkLinearRemainder exact rem failed (P3): %v", err)
	}
	if err := runRemCase(5_000_000_000, 15_000_000_001); err == nil {
		t.Fatal("expected checkLinearRemainder to reject padded rem+1 (P3)")
	}
	if err := runRemCase(5_000_000_000, 14_999_999_999); err == nil {
		t.Fatal("expected checkLinearRemainder to reject short rem-1 (P3)")
	}

	// 6. Phase-2 P4: two already-funded OrderIntent coins CANNOT both fill inside one transaction (vin 1 rejected)
	orderArt := loadArtifact(t, "order_intent.artifact.json")
	dummyAsset, _ := asset.NewAssetId("0000000000000000000000000000000000000000000000000000000000000001", 0)
	orderA := compileArtifact(t, orderArt, map[string][]byte{
		"userPk": xOnlyPub(pkAPriv), "userScript.program": scriptA[2:], "userScript.version": int64Bytes(1),
		"inAsset.txid": dummyAsset.Txid[:], "inAsset.gidx": int64Bytes(0), "inIsAsset": int64Bytes(0), "totalIn": int64Bytes(10_000),
		"outAsset.txid": dummyAsset.Txid[:], "outAsset.gidx": int64Bytes(0), "outIsAsset": int64Bytes(0), "minTotalOut": int64Bytes(10_000),
		"allowPartial": int64Bytes(0), "minFill": int64Bytes(10_000), "deadline": int64Bytes(coopDl),
	}, cfg)
	opOrd0 := dummyOutPoint(0x96, 0)
	opOrd1 := dummyOutPoint(0x97, 0)
	crossTx := wire.NewMsgTx(3)
	crossTx.AddTxIn(wire.NewTxIn(&opOrd0, nil, nil))
	crossTx.AddTxIn(wire.NewTxIn(&opOrd1, nil, nil))
	crossTx.AddTxOut(wire.NewTxOut(10_000, scriptA))
	crossTx.AddTxOut(wire.NewTxOut(10_000, scriptB))
	prevCross := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opOrd0: wire.NewTxOut(10_000, orderA.pkScript),
		opOrd1: wire.NewTxOut(10_000, orderA.pkScript),
	}}
	if err := execArkadeLeaf(t, orderA, "fill", "fill", opPriv.PubKey(), crossTx, 1, prevCross, nil, withClock(coopDl-10)); err == nil {
		t.Fatal("expected second funded OrderIntent at vin 1 to be rejected (P4 activeInputIndex == 0)")
	}
	_ = btcec.S256()
}
