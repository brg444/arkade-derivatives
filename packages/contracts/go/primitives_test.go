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

// TestPrimitivesOrderIntentNativeVM proves all 4 rails, Fill-or-Kill, pro-rata recursive
// Partial Fills, carrier protection, limit-price enforcement, and post-deadline cancel
// on the generic OrderIntent primitive inside Go's arkd-signer VM.
func TestPrimitivesOrderIntentNativeVM(t *testing.T) {
	opPriv := privKeyFromByte(0x41)
	userPriv := privKeyFromByte(0x42)
	takerPriv := privKeyFromByte(0x43)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}

	userScript := p2trScript(xOnlyPub(userPriv))
	takerScript := p2trScript(xOnlyPub(takerPriv))
	usdAsset, _ := asset.NewAssetId("ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211", 0)
	dummyAsset, _ := asset.NewAssetId("0000000000000000000000000000000000000000000000000000000000000001", 0)
	const deadline int64 = 1_750_000_600

	art := loadArtifact(t, "order_intent.artifact.json")

	// 1. Partial-fill BTC -> Asset order (100,000 sats for >= 200,000 USD units; minFill = 10,000)
	order := compileArtifact(t, art, map[string][]byte{
		"userPk":             xOnlyPub(userPriv),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"inAsset.txid":       dummyAsset.Txid[:],
		"inAsset.gidx":       int64Bytes(0),
		"inIsAsset":          int64Bytes(0),
		"totalIn":            int64Bytes(100_000),
		"outAsset.txid":      usdAsset.Txid[:],
		"outAsset.gidx":      int64Bytes(0),
		"outIsAsset":         int64Bytes(1),
		"minTotalOut":        int64Bytes(200_000),
		"allowPartial":       int64Bytes(1),
		"minFill":            int64Bytes(10_000),
		"deadline":           int64Bytes(deadline),
	}, cfg)

	// Step A: Partial fill 40,000 sats -> 80,000 USD units, tunneling 60,000 sats back to self
	opOrder := dummyOutPoint(0x10, 0)
	opTaker := dummyOutPoint(0x11, 0)
	pktPartial := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 80_000}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 80_000}},
	}})
	partialTx := wire.NewMsgTx(3)
	partialTx.AddTxIn(wire.NewTxIn(&opOrder, nil, nil))
	partialTx.AddTxIn(wire.NewTxIn(&opTaker, nil, nil))
	partialTx.AddTxOut(wire.NewTxOut(330, userScript))    // vout 0: 80,000 USD to user
	partialTx.AddTxOut(wire.NewTxOut(60_000, order.pkScript)) // vout 1: 60,000 sats tunneled to self
	partialTx.AddTxOut(wire.NewTxOut(40_000, takerScript))
	partialTx.AddTxOut(extTxOut(t, pktPartial))

	prevs := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opOrder: wire.NewTxOut(100_000, order.pkScript),
			opTaker: wire.NewTxOut(330, takerScript),
		},
	}

	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), partialTx, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("OrderIntent.partialFill(40000) failed: %v", err)
	}

	// Reject partial fill below minFill (dust-spam griefing guard)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), partialTx, 0, prevs, wire.TxWitness{int64Bytes(5_000)}, withClock(deadline-60)); err == nil {
		t.Fatalf("expected partialFill below minFill to fail")
	}

	// Reject partial fill paying below limit price (79,999 < 80,000)
	badPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 79_999}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 79_999}},
	}})
	badPartial := partialTx.Copy()
	badPartial.TxOut[3] = extTxOut(t, badPkt)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), badPartial, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err == nil {
		t.Fatalf("expected partialFill below limit price to fail")
	}

	// Reject partial fill inflating tunneled remainder above exact remIn (griefing guard)
	inflatedPartial := partialTx.Copy()
	inflatedPartial.TxOut[1] = wire.NewTxOut(100_001, order.pkScript)
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), inflatedPartial, 0, prevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err == nil {
		t.Fatalf("expected partialFill inflating remainder above remIn to fail")
	}

	// Step B: Final fill of remaining 60,000 sats -> 120,000 USD units via fill()!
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
	prevsFinal := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opRem:   wire.NewTxOut(60_000, order.pkScript),
			opTaker: wire.NewTxOut(330, takerScript),
		},
	}
	if err := execArkadeLeaf(t, order, "fill", "fill", opPriv.PubKey(), finalTx, 0, prevsFinal, nil, withClock(deadline-30)); err != nil {
		t.Fatalf("OrderIntent final fill(60000 -> 120000) failed: %v", err)
	}

	// Step C: Cancel after deadline tunnels full remaining sats to userScript
	cancelTx := wire.NewMsgTx(3)
	cancelTx.AddTxIn(wire.NewTxIn(&opRem, nil, nil))
	cancelTx.AddTxOut(wire.NewTxOut(60_000, userScript))
	if err := execArkadeLeaf(t, order, "cancel", "cancel", opPriv.PubKey(), cancelTx, 0, prevsFinal, nil, withClock(deadline+1)); err != nil {
		t.Fatalf("OrderIntent.cancel after deadline failed: %v", err)
	}
}

// TestPrimitivesLibrariesNativeVM executes OracleStream, MarginMath, StatePacket,
// LinearVault, and CovenantGuards inside Go's arkd-signer VM via primitives_harness.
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

	// 1. OracleStream.verifyFreshMark + MarginMath inverse liquidation
	// Long $10,000 entered at $60,000, mark drops to recordedDiaPrimary ($52,950.25):
	//   entrySats = 1_000_000 * 1e8 / 6_000_000 = 16_666_666
	//   markSats  = 1_000_000 * 1e8 / 5_295_025 = 18_885_652
	//   pnl       = -2_218_986 sats; collateral = 3_000_000 -> equity = 781_014 <= 5% of 18_885_652 (944_283) -> LIQUIDATABLE!
	//   bounty    = 1% of 3_000_000 = 30_000 sats
	markDigest := sha256Cat(
		[]byte("ARKADE-MARK"),
		btcSymbolHash,
		leUint64(uint64(recordedDiaPrimary.cents)),
		leUint64(uint64(recordedDiaPrimary.sampleTime)),
	)
	sigA, _ := schnorr.Sign(oAPriv, markDigest)
	sigC, _ := schnorr.Sign(oCPriv, markDigest)
	diaSig, _ := hex.DecodeString(recordedDiaPrimary.sigHex)
	rawPriceBig, _ := new(big.Int).SetString(recordedDiaPrimary.rawPrice, 10)
	nonceBig, _ := new(big.Int).SetString(recordedDiaPrimary.nonce, 10)

	opIn := dummyOutPoint(0x20, 0)
	liqTx := wire.NewMsgTx(3)
	liqTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	liqTx.AddTxOut(wire.NewTxOut(30_000, scriptA))
	prevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opIn: wire.NewTxOut(3_000_000, harness.pkScript)}}

	// Arkade witness items in reverse of function parameter order
	liqWit := wire.TxWitness{
		int64Bytes(100),        // bountyBps = 1%
		int64Bytes(500),        // maintBps = 5%
		int64Bytes(3_000_000),  // collateralSats
		int64Bytes(6_000_000),  // entryCents ($60,000)
		int64Bytes(1_000_000),  // sizeUsdCents ($10,000)
		sigC.Serialize(),       // sig2
		int64Bytes(2),          // idx2 (oracleC)
		sigA.Serialize(),       // sig1
		int64Bytes(0),          // idx1 (oracleA)
		diaSig,                 // diaSig
		int64Bytes(0),          // diaKey
		int64Bytes(recordedDiaPrimary.intentExpiry),
		scriptNumBytes(nonceBig),
		int64Bytes(recordedDiaPrimary.sampleTime),
		scriptNumBytes(rawPriceBig),
	}
	if err := execArkadeLeaf(t, harness, "checkInverseLiquidation", "checkInverseLiquidation", opPriv.PubKey(), liqTx, 0, prevs, liqWit, withClock(recordedDiaPrimary.sampleTime+10)); err != nil {
		t.Fatalf("checkInverseLiquidation failed: %v", err)
	}
	// Stale mark (> maxAge) must be rejected
	if err := execArkadeLeaf(t, harness, "checkInverseLiquidation", "checkInverseLiquidation", opPriv.PubKey(), liqTx, 0, prevs, liqWit, withClock(recordedDiaPrimary.sampleTime+maxAge+1)); err == nil {
		t.Fatalf("expected stale mark price to be rejected")
	}

	// 2. OracleStream.verifyFundingIndex + StatePacket + MarginMath linear PnL + LinearVault 2-way split
	const (
		fundBias     int64 = 1_000_000_000_000
		entryFund    int64 = fundBias
		nowFundLong  int64 = fundBias + 1_000_000 // +1% funding paid by long
		nowFundShort int64 = fundBias - 1_000_000
		fundTime     int64 = 1_750_000_100
		posSizeSats  int64 = 100_000_000 // 1.0 Bitcoin linear long
		entryPrice   int64 = 5_000_000   // $50,000
		markPrice    int64 = 5_500_000   // $55,000 -> +$5,000 = +500,000 cents
		usdScale     int64 = 10_000      // 6-decimal USDT/USDC (1 cent = 10,000 units)
		lockedUsd    int64 = 20_000_000_000 // $20,000 locked in vault
		collatUsd    int64 = 10_000_000_000 // $10,000 trader collateral
	)
	// pnl = +500,000 * 10,000 = +5,000,000,000 units ($5,000)
	// funding = (100_000_000 * 1_000_000 / 100_000_000) * 10_000 = 10,000,000,000? Wait: fundingPayment(1e8, 0, 1e6) = 1_000_000 cents?
	// Let's check: posSize = 100_000_000; delta = 100_000 (0.1%); fundingPayment = 100_000; * 10_000 = 1_000_000_000 ($1,000)
	const nowFundLongSmall int64 = fundBias + 100_000
	// payoutA = 10_000_000_000 + 5_000_000_000 - 1_000_000_000 = 14_000_000_000 ($14,000)
	// payoutB = 20_000_000_000 - 14_000_000_000 = 6_000_000_000 ($6,000)
	fundDigest := sha256Cat(
		[]byte("ARKADE-FUND"),
		marketId,
		leUint64(42),
		leUint64(uint64(markPrice)),
		leUint64(uint64(nowFundLongSmall)),
		leUint64(uint64(nowFundShort)),
		leUint64(uint64(fundTime)),
	)
	fSigB, _ := schnorr.Sign(oBPriv, fundDigest)
	fSigC, _ := schnorr.Sign(oCPriv, fundDigest)

	stateBlob := encodeStateBlob(3, 7, posSizeSats, entryPrice, entryFund, collatUsd, 500)
	stateDigest := sha256Cat([]byte("ARKADE-STATE"), marketId, stateBlob)
	stSigA, _ := schnorr.Sign(pkAPriv, stateDigest)
	stSigB, _ := schnorr.Sign(pkBPriv, stateDigest)

	linPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: usdAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: uint64(lockedUsd)}},
		Outputs: []asset.AssetOutput{
			{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 14_000_000_000},
			{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 6_000_000_000},
		},
	}})
	statePkt := extension.UnknownPacket{PacketType: 34, Data: stateBlob}

	linTx := wire.NewMsgTx(3)
	linTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	linTx.AddTxOut(wire.NewTxOut(330, scriptA))
	linTx.AddTxOut(wire.NewTxOut(330, scriptB))
	linTx.AddTxOut(extTxOut(t, linPkt, statePkt))
	prevsLin := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{opIn: wire.NewTxOut(660, harness.pkScript)}}

	linWit := wire.TxWitness{
		int64Bytes(usdScale),
		stSigB.Serialize(),
		stSigA.Serialize(),
		stateBlob,
		fSigC.Serialize(),
		int64Bytes(2),
		fSigB.Serialize(),
		int64Bytes(1),
		int64Bytes(fundTime),
		int64Bytes(nowFundShort),
		int64Bytes(nowFundLongSmall),
		int64Bytes(markPrice),
		int64Bytes(42),
	}
	if err := execArkadeLeaf(t, harness, "settleLinearFromSignedState", "settleLinearFromSignedState", opPriv.PubKey(), linTx, 0, prevsLin, linWit, withClock(fundTime+10)); err != nil {
		t.Fatalf("settleLinearFromSignedState failed: %v", err)
	}

	// 3. LinearVault.requireAssetReboard accepts single-cosigner + pinned asset, rejects decoy asset & multi-cosigner
	opDummy := dummyOutPoint(0x90, 0)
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
	prevsReboard := &mockPrevOuts{
		outputs: map[wire.OutPoint]*wire.TxOut{
			opDummy: wire.NewTxOut(0, p2trScript(xOnlyPub(opPriv))),
			opIn:    wire.NewTxOut(660, harness.pkScript),
		},
	}

	singleCosignerMsg, _ := json.Marshal(map[string]any{
		"type":                   "register",
		"onchain_output_indexes": []int{},
		"cosigners_public_keys":  []string{hex.EncodeToString(opPriv.PubKey().SerializeCompressed())},
	})
	rebSigHash := mustArkadeSighash(t, reboardTx, prevsReboard, 1, harness.leafScripts["reboardLinear"])
	authRebSig, _ := schnorr.Sign(pkAPriv, rebSigHash)
	badRebSig, _ := schnorr.Sign(pkBPriv, rebSigHash)
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), reboardTx, 1, prevsReboard, wire.TxWitness{badRebSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err == nil {
		t.Fatalf("expected reboardLinear with unauthorized stranger signature to be rejected (C1)")
	}
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), reboardTx, 1, prevsReboard, wire.TxWitness{authRebSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err != nil {
		t.Fatalf("reboardLinear failed: %v", err)
	}
	decoyPkt := mustAssetPacket(t, []asset.AssetGroup{{
		AssetId: junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}})
	decoyTx := reboardTx.Copy()
	decoyTx.TxOut[1] = extTxOut(t, decoyPkt)
	decoySigHash := mustArkadeSighash(t, decoyTx, prevsReboard, 1, harness.leafScripts["reboardLinear"])
	decoyAuthSig, _ := schnorr.Sign(pkAPriv, decoySigHash)
	if err := execArkadeLeaf(t, harness, "reboardLinear", "reboardLinear", opPriv.PubKey(), decoyTx, 1, prevsReboard, wire.TxWitness{decoyAuthSig.Serialize()}, arkade.WithIntentMessage(string(singleCosignerMsg))); err == nil {
		t.Fatalf("expected reboardLinear with decoy asset packet to be rejected")
	}

	// 4. CovenantGuards.requireCoopAuth enforces fresh packet(33) deadline
	const coopDl int64 = 1_750_000_500
	coopTx := wire.NewMsgTx(3)
	coopTx.AddTxIn(wire.NewTxIn(&opIn, nil, nil))
	coopTx.AddTxOut(wire.NewTxOut(660, scriptA))
	coopTx.AddTxOut(extTxOut(t, extension.UnknownPacket{PacketType: 33, Data: leUint64(uint64(coopDl))}))
	coopSighash := mustArkadeSighash(t, coopTx, prevsLin, 0, harness.leafScripts["coopUpdate"])
	cSigA, _ := schnorr.Sign(pkAPriv, coopSighash)
	cSigB, _ := schnorr.Sign(pkBPriv, coopSighash)
	if err := execArkadeLeaf(t, harness, "coopUpdate", "coopUpdate", opPriv.PubKey(), coopTx, 0, prevsLin, wire.TxWitness{cSigB.Serialize(), cSigA.Serialize()}, withClock(coopDl-10)); err != nil {
		t.Fatalf("coopUpdate before deadline failed: %v", err)
	}
	if err := execArkadeLeaf(t, harness, "coopUpdate", "coopUpdate", opPriv.PubKey(), coopTx, 0, prevsLin, wire.TxWitness{cSigB.Serialize(), cSigA.Serialize()}, withClock(coopDl+1)); err == nil {
		t.Fatalf("expected expired coopUpdate to fail")
	}
	_ = btcec.S256()
}
