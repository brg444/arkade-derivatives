package contractstest

import (
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/extension"
	"github.com/arkade-os/emulator/pkg/arkade"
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

// TestOrderIntentNativeVM proves all 4 rails (BTC->BTC, BTC->Asset, Asset->BTC, Asset->Asset),
// Fill-or-Kill, pro-rata recursive partial fills, minimum remainder checks, maker-authorized
// renewal, institutional partial size, overfunded BTC partial orders, remainder-inflation
// rejection, and post-deadline cancel inside Go's native arkd-signer VM.
func TestOrderIntentNativeVM(t *testing.T) {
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

	// 1. Pure BTC -> BTC rail (no asset packet) — FoK, partialFill, chained final fill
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
	btcPartialTx.AddTxOut(wire.NewTxOut(40_330, userScript))
	btcPartialTx.AddTxOut(wire.NewTxOut(60_000, btcOrder.pkScript))
	btcPartialTx.AddTxOut(wire.NewTxOut(40_000, takerScript))
	btcPrevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opBtc:   wire.NewTxOut(100_330, btcOrder.pkScript),
		opTaker: wire.NewTxOut(40_000, takerScript),
	}}
	if err := execArkadeLeaf(t, btcOrder, "partialFill", "partialFill", opPriv.PubKey(), btcPartialTx, 0, btcPrevs, wire.TxWitness{int64Bytes(40_000)}, withClock(deadline-60)); err != nil {
		t.Fatalf("BTC->BTC overfunded partialFill failed: %v", err)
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
		t.Fatalf("BTC->BTC final fill failed: %v", err)
	}

	// 2. BTC -> Asset rail (100,000 sats -> 200,000 USD units; partialFill, final fill, reboard, cancel)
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
	if err := execArkadeLeaf(t, order, "partialFill", "partialFill", opPriv.PubKey(), partialTx, 0, prevs, wire.TxWitness{int64Bytes(5_000)}, withClock(deadline-60)); err == nil {
		t.Fatal("expected partialFill below minFill to fail")
	}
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
		t.Fatal("expected partialFill leaving remIn < minFill to fail")
	}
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

	// Maker-authorized reboard passes for userPriv and rejects stranger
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
		t.Fatalf("OrderIntent.reboard maker signature failed: %v", err)
	}

	// Cancel after deadline
	cancelTx := wire.NewMsgTx(3)
	cancelTx.AddTxIn(wire.NewTxIn(&opRem, nil, nil))
	cancelTx.AddTxOut(wire.NewTxOut(60_000, userScript))
	if err := execArkadeLeaf(t, order, "cancel", "cancel", opPriv.PubKey(), cancelTx, 0, prevsFinal, nil, withClock(deadline+1)); err != nil {
		t.Fatalf("OrderIntent.cancel after deadline failed: %v", err)
	}

	// 3. Asset -> BTC rail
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

	// 4. Asset -> Asset rail at institutional $100,000 partial size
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
		t.Fatalf("Asset->Asset $100k partialFill failed: %v", err)
	}
}
