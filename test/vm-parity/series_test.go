package contractstest

import (
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

func makeAssetId(tag byte, gidx uint16) asset.AssetId {
	var h chainhash.Hash
	h[0] = tag
	return asset.AssetId{Txid: h, Index: gidx}
}

func TestSeriesAtomicOpenBorrowerCarrierExitBurnMergeReboardAndQuorumRedeem(t *testing.T) {
	opPriv := privKeyFromByte(11)
	oracleAPriv := privKeyFromByte(12)
	oracleBPriv := privKeyFromByte(13)
	oracleCPriv := privKeyFromByte(14)
	backupAPriv := privKeyFromByte(15)
	backupBPriv := privKeyFromByte(16)
	keeperAPriv := privKeyFromByte(19)
	keeperBPriv := privKeyFromByte(20)
	userPriv := privKeyFromByte(17)
	mmPriv := privKeyFromByte(18)

	cfg := operatorConfig{
		operatorKey:       opPriv.PubKey(),
		operatorExitDelay: testOperatorExitDelay,
	}
	userScript := p2trScript(xOnlyPub(userPriv))
	mmScript := p2trScript(xOnlyPub(mmPriv))

	ctrlAsset := makeAssetId(0xaa, 0)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	usdAsset := makeAssetId(0xbb, 0)
	junkAsset := makeAssetId(0xcc, 0)

	dia := recordedDiaPrimary // $52,950.25 at expiry 1796310900
	vaultArt := loadArtifact(t, "series_vault.artifact.json")
	mintArt := loadArtifact(t, "series_mint.artifact.json")
	openArt := loadArtifact(t, "series_open_intent.artifact.json")
	exitArt := loadArtifact(t, "series_exit_intent.artifact.json")

	bindVaultAndMint := func(dia recordedDia, kind, strike1, strike2 int64) (compiledContract, compiledContract) {
		vArgs := map[string][]byte{
			"kind":            int64Bytes(kind),
			"strike1":         int64Bytes(strike1),
			"strike2":         int64Bytes(strike2),
			"expiry":          int64Bytes(dia.Expiry),
			"longAsset.txid":  append([]byte(nil), longAsset.Txid[:]...),
			"longAsset.gidx":  int64Bytes(int64(longAsset.Index)),
			"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...),
			"shortAsset.gidx": int64Bytes(int64(shortAsset.Index)),
			"oraclePk":        xOnlyPub(oracleAPriv),
			"oracleB":         xOnlyPub(oracleBPriv),
			"oracleC":         xOnlyPub(oracleCPriv),
			"backupPkA":       xOnlyPub(backupAPriv),
			"backupPkB":       xOnlyPub(backupBPriv),
			"keeperPkA":       xOnlyPub(keeperAPriv),
			"keeperPkB":       xOnlyPub(keeperBPriv),
			"emergencyDelay":  int64Bytes(exitSequence(testEmergencyDelay)),
		}
		vault := compileArtifact(t, vaultArt, vArgs, cfg)
		mArgs := map[string][]byte{
			"controlAsset.txid":   append([]byte(nil), ctrlAsset.Txid[:]...),
			"controlAsset.gidx":   int64Bytes(int64(ctrlAsset.Index)),
			"longAsset.txid":      append([]byte(nil), longAsset.Txid[:]...),
			"longAsset.gidx":      int64Bytes(int64(longAsset.Index)),
			"shortAsset.txid":     append([]byte(nil), shortAsset.Txid[:]...),
			"shortAsset.gidx":     int64Bytes(int64(shortAsset.Index)),
			"vaultScript.program": vault.pkScript[2:],
			"vaultScript.version": int64Bytes(1),
			"expiry":              int64Bytes(dia.Expiry),
			"backupPkA":           xOnlyPub(backupAPriv),
			"backupPkB":           xOnlyPub(backupBPriv),
			"keeperPkA":           xOnlyPub(keeperAPriv),
			"keeperPkB":           xOnlyPub(keeperBPriv),
			"emergencyDelay":      int64Bytes(exitSequence(testEmergencyDelay)),
		}
		mint := compileArtifact(t, mintArt, mArgs, cfg)
		return vault, mint
	}

	// 1. Atomic Open (Rail B USD) enforcing borrower-funded 330-sat Long carrier!
	vault0, mint0 := bindVaultAndMint(dia, 0, 2_500_000, 8_000_000)
	collateral := int64(50_000)
	carrier := int64(330)
	usdOut := uint64(120_000) // $1,200.00
	deadline := dia.Expiry - 3600

	openArgs := map[string][]byte{
		"userPk":               xOnlyPub(userPriv),
		"userScript.program":   userScript[2:],
		"userScript.version":   int64Bytes(1),
		"mintScript.program":   mint0.pkScript[2:],
		"mintScript.version":   int64Bytes(1),
		"vaultScript.program":  vault0.pkScript[2:],
		"vaultScript.version":  int64Bytes(1),
		"payoutScript.program": userScript[2:],
		"payoutScript.version": int64Bytes(1),
		"longAsset.txid":       append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":      append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":      int64Bytes(int64(shortAsset.Index)),
		"collateral":           int64Bytes(collateral),
		"payoutAmount":         int64Bytes(0),
		"payoutAsset.txid":     append([]byte(nil), usdAsset.Txid[:]...),
		"payoutAsset.gidx":     int64Bytes(int64(usdAsset.Index)),
		"payoutAssetAmount":    int64Bytes(int64(usdOut)),
		"deadline":             int64Bytes(deadline),
	}
	openIntent := compileArtifact(t, openArt, openArgs, cfg)

	opMint := dummyOutPoint(20, 0)
	opOpen := dummyOutPoint(21, 0)
	opMmUsd := dummyOutPoint(22, 0)
	opMmBtc := dummyOutPoint(23, 0)

	openPkt := asset.Packet{
		{
			AssetId: &ctrlAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
		},
		{
			AssetId: &longAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: uint64(collateral)}},
		},
		{
			AssetId: &shortAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 4, Amount: uint64(collateral)}},
		},
		{
			AssetId: &usdAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 2, Amount: usdOut}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: usdOut}},
		},
	}

	openTx := wire.NewMsgTx(3)
	openTx.AddTxIn(wire.NewTxIn(&opMint, nil, nil))
	openTx.AddTxIn(wire.NewTxIn(&opOpen, nil, nil))
	openTx.AddTxIn(wire.NewTxIn(&opMmUsd, nil, nil))
	openTx.AddTxIn(wire.NewTxIn(&opMmBtc, nil, nil))
	openTx.AddTxOut(wire.NewTxOut(carrier, mint0.pkScript))     // vout 0: renewed mint lane
	openTx.AddTxOut(wire.NewTxOut(collateral, vault0.pkScript)) // vout 1: pooled BTC vault
	openTx.AddTxOut(wire.NewTxOut(carrier, userScript))         // vout 2: USD payout
	openTx.AddTxOut(wire.NewTxOut(carrier, userScript))         // vout 3: user Long tokens + user's own 330-sat carrier!
	openTx.AddTxOut(wire.NewTxOut(carrier, mmScript))           // vout 4: MM Short tokens
	openTx.AddTxOut(makeAssetPacketTxOut(t, openPkt))

	// Must REJECT when borrower only funded `collateral` without their 330-sat Long carrier!
	shortPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opMint:  wire.NewTxOut(carrier, mint0.pkScript),
		opOpen:  wire.NewTxOut(collateral, openIntent.pkScript), // missing 330-sat carrier
		opMmUsd: wire.NewTxOut(carrier, mmScript),
		opMmBtc: wire.NewTxOut(carrier, mmScript),
	}}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", cfg.operatorKey, openTx, 1, shortPrev, nil, withClock(deadline-60)); err == nil {
		t.Fatal("expected SeriesOpenIntent.finalize to reject intent without borrower-funded 330-sat Long carrier")
	}

	// PASSES when borrower locks `collateral + 330`: BOTH SeriesMint.mint (vin 0) AND SeriesOpenIntent.finalize (vin 1) pass!
	goodPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opMint:  wire.NewTxOut(carrier, mint0.pkScript),
		opOpen:  wire.NewTxOut(collateral+carrier, openIntent.pkScript),
		opMmUsd: wire.NewTxOut(carrier, mmScript),
		opMmBtc: wire.NewTxOut(carrier, mmScript),
	}}
	if err := execArkadeLeaf(t, mint0, "mint", "mint", cfg.operatorKey, openTx, 0, goodPrev, nil, withClock(deadline-60)); err != nil {
		t.Fatalf("SeriesMint.mint failed: %v", err)
	}
	if err := execArkadeLeaf(t, openIntent, "finalize", "finalize", cfg.operatorKey, openTx, 1, goodPrev, nil, withClock(deadline-60)); err != nil {
		t.Fatalf("SeriesOpenIntent.finalize failed: %v", err)
	}

	// 2. SeriesExitIntent preserves user's own carrier sats alongside minBtcOut
	exitArgs := map[string][]byte{
		"userPk":             xOnlyPub(userPriv),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"minBtcOut":          int64Bytes(collateral),
		"deadline":           int64Bytes(deadline),
	}
	exitIntent := compileArtifact(t, exitArt, exitArgs, cfg)
	opExit := dummyOutPoint(24, 0)
	opMmExit := dummyOutPoint(25, 0)
	exitPkt := asset.Packet{{
		AssetId: &longAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: uint64(collateral)}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: uint64(collateral)}},
	}}
	exitTx := wire.NewMsgTx(3)
	exitTx.AddTxIn(wire.NewTxIn(&opExit, nil, nil))
	exitTx.AddTxIn(wire.NewTxIn(&opMmExit, nil, nil))
	exitTx.AddTxOut(wire.NewTxOut(collateral+carrier, userScript))
	exitTx.AddTxOut(wire.NewTxOut(carrier, mmScript))
	exitTx.AddTxOut(makeAssetPacketTxOut(t, exitPkt))
	exitPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opExit:   wire.NewTxOut(carrier, exitIntent.pkScript),
		opMmExit: wire.NewTxOut(collateral+carrier, mmScript),
	}}
	if err := execArkadeLeaf(t, exitIntent, "finalize", "finalize", cfg.operatorKey, exitTx, 0, exitPrev, nil, withClock(deadline-10)); err != nil {
		t.Fatalf("SeriesExitIntent.finalize failed: %v", err)
	}
	exitSkim := exitTx.Copy()
	exitSkim.TxOut[0].Value = collateral // attempts to pocket user's 330-sat carrier!
	if err := execArkadeLeaf(t, exitIntent, "finalize", "finalize", cfg.operatorKey, exitSkim, 0, exitPrev, nil, withClock(deadline-10)); err == nil {
		t.Fatal("expected SeriesExitIntent.finalize to reject skimming user carrier sats")
	}

	// 3. Generalized SeriesVault maturity redemption (2-of-3 quorum) for BOTH kind 0 (Call/NCL) AND kind 1 (Put / Put Spread)!
	seriesCases := []struct {
		name        string
		observation recordedDia
		kind        int64
		strike1     int64
		strike2     int64
		qty         int64
		wantLong    int64
		wantShort   int64
	}{
		{"secondary_signer", recordedDia1, 0, 2_500_000, 0, 100_000, 100_000 * (5_872_826 - 2_500_000) / 5_872_826, 100_000 * 2_500_000 / 5_872_826},
		{"kind0_uncapped_ncl", recordedDiaPrimary, 0, 2_500_000, 0, 100_000, 52_785, 47_214},
		{"kind0_capped_ncl_above_cap", recordedDiaPrimary, 0, 2_500_000, 4_500_000, 100_000, 37_771, 62_228},
		{"kind1_inverse_put_itm", recordedDiaPrimary, 1, 7_000_000, 0, 100_000, 32_199, 67_800},
		{"kind1_put_spread_floor_hit", recordedDiaPrimary, 1, 7_000_000, 5_500_000, 100_000, 28_328, 71_671},
	}

	for _, tc := range seriesCases {
		t.Run(tc.name, func(t *testing.T) {
			dia := tc.observation
			digest := fixDigest(dia.Expiry, dia.Cents, dia.SampleTime)
			sigA, _ := schnorr.Sign(oracleAPriv, digest)
			sigB, _ := schnorr.Sign(oracleBPriv, digest)
			sigC, _ := schnorr.Sign(oracleCPriv, digest)
			// Witness stack order: reverse of (price, time, nonce, intentExpiry, diaKey, sig, idx1, sig1, idx2, sig2)
			makeQuorumWit := func(i1 int64, s1 *schnorr.Signature, i2 int64, s2 *schnorr.Signature) wire.TxWitness {
				return wire.TxWitness{
					s2.Serialize(),
					int64Bytes(i2),
					s1.Serialize(),
					int64Bytes(i1),
					mustHex(t, dia.SigHex),
					int64Bytes(dia.DiaKey),
					int64Bytes(dia.IntentExpiry),
					scriptNumBytes(mustBigInt(dia.Nonce)),
					int64Bytes(dia.SampleTime),
					scriptNumBytes(mustBigInt(dia.RawPrice)),
				}
			}
			wit01 := makeQuorumWit(0, sigA, 1, sigB)
			wit12 := makeQuorumWit(1, sigB, 2, sigC)
			witBad := makeQuorumWit(0, sigA, 1, sigC) // wrong key for idx 1

			if tc.wantLong+tc.wantShort > tc.qty {
				t.Fatalf("solvency violated: %d + %d > %d", tc.wantLong, tc.wantShort, tc.qty)
			}
			v, _ := bindVaultAndMint(dia, tc.kind, tc.strike1, tc.strike2)
			opV := dummyOutPoint(30, 0)
			opTok := dummyOutPoint(31, 0)

			// Redeem Long with Quorum (0,1)
			longRem := tc.qty - tc.wantLong
			longPkt := asset.Packet{{
				AssetId: &longAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(tc.qty)}},
			}}
			longTx := wire.NewMsgTx(3)
			longTx.AddTxIn(wire.NewTxIn(&opV, nil, nil))
			longTx.AddTxIn(wire.NewTxIn(&opTok, nil, nil))
			longTx.AddTxOut(wire.NewTxOut(longRem, v.pkScript))
			longTx.AddTxOut(wire.NewTxOut(tc.wantLong+carrier, userScript))
			longTx.AddTxOut(makeAssetPacketTxOut(t, longPkt))
			longPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
				opV:   wire.NewTxOut(tc.qty, v.pkScript),
				opTok: wire.NewTxOut(carrier, userScript),
			}}
			if err := execArkadeLeaf(t, v, "redeemLong", "redeemLong", cfg.operatorKey, longTx, 0, longPrev, wit01, withClock(dia.Expiry+65)); err != nil {
				t.Fatalf("redeemLong quorum (0,1) failed: %v", err)
			}
			if err := execArkadeLeaf(t, v, "redeemLong", "redeemLong", cfg.operatorKey, longTx, 0, longPrev, withHighS(wit01, 4), withClock(dia.Expiry+65)); err == nil {
				t.Fatal("accepted high-S DIA signature in series redemption")
			}
			if err := execArkadeLeaf(t, v, "redeemLong", "redeemLong", cfg.operatorKey, longTx, 0, longPrev, witBad, withClock(dia.Expiry+65)); err == nil {
				t.Fatal("expected redeemLong to reject mismatched quorum key")
			}

			// Redeem Short with Quorum (1,2) from exact vault remainder
			shortRem := longRem - tc.wantShort
			shortPkt := asset.Packet{{
				AssetId: &shortAsset,
				Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(tc.qty)}},
			}}
			shortTx := wire.NewMsgTx(3)
			shortTx.AddTxIn(wire.NewTxIn(&opV, nil, nil))
			shortTx.AddTxIn(wire.NewTxIn(&opTok, nil, nil))
			// The token carrier funds any top-up of the remaining vault output.
			recipient := tc.wantShort + carrier
			if shortRem > 0 {
				out0 := shortRem
				if out0 < carrier {
					recipient -= carrier - out0
					out0 = carrier
				}
				shortTx.AddTxOut(wire.NewTxOut(out0, v.pkScript))
			}
			shortTx.AddTxOut(wire.NewTxOut(recipient, mmScript))
			shortTx.AddTxOut(makeAssetPacketTxOut(t, shortPkt))
			var totalOut int64
			for _, output := range shortTx.TxOut {
				totalOut += output.Value
			}
			if totalOut != longRem+carrier {
				t.Fatalf("unbalanced short redemption: outputs %d, inputs %d", totalOut, longRem+carrier)
			}
			shortPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
				opV:   wire.NewTxOut(longRem, v.pkScript),
				opTok: wire.NewTxOut(carrier, mmScript),
			}}
			if err := execArkadeLeaf(t, v, "redeemShort", "redeemShort", cfg.operatorKey, shortTx, 0, shortPrev, wit12, withClock(dia.Expiry+65)); err != nil {
				t.Fatalf("redeemShort quorum (1,2) failed: %v", err)
			}
		})
	}

	// 4. Native SeriesMint.reboard requires authorized keeper signature (C1 fix), rejects decoy packet
	//    and multi-cosigner proof, passes with controlAsset + single cosigner, and supports `delete`.
	goodProof := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}`
	deleteProof := `{"type":"delete","expire_at":0}`
	badCosigners := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]}`
	toSpend := dummyOutPoint(40, 0)
	laneOp := dummyOutPoint(41, 0)
	rebPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, mmScript),
		laneOp:  wire.NewTxOut(carrier, mint0.pkScript),
	}}
	decoyPkt := asset.Packet{{
		AssetId: &junkAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}
	decoyTx := wire.NewMsgTx(2)
	decoyTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	decoyTx.AddTxIn(wire.NewTxIn(&laneOp, nil, nil))
	decoyTx.AddTxOut(wire.NewTxOut(carrier, mint0.pkScript))
	decoyTx.AddTxOut(makeAssetPacketTxOut(t, decoyPkt))
	decoySighash := mustArkadeSighash(t, decoyTx, rebPrev, 1, mint0.leafScripts["reboard"])
	decoySig, _ := schnorr.Sign(keeperAPriv, decoySighash)
	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, decoyTx, 1, rebPrev, wire.TxWitness{decoySig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(goodProof)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject decoy asset packet")
	}

	goodPkt := asset.Packet{{
		AssetId: &ctrlAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
	}}
	goodRebTx := wire.NewMsgTx(2)
	goodRebTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	goodRebTx.AddTxIn(wire.NewTxIn(&laneOp, nil, nil))
	goodRebTx.AddTxOut(wire.NewTxOut(carrier, mint0.pkScript))
	goodRebTx.AddTxOut(makeAssetPacketTxOut(t, goodPkt))
	goodSighash := mustArkadeSighash(t, goodRebTx, rebPrev, 1, mint0.leafScripts["reboard"])
	keeperASig, _ := schnorr.Sign(keeperAPriv, goodSighash)
	keeperBSig, _ := schnorr.Sign(keeperBPriv, goodSighash)
	strangerSig, _ := schnorr.Sign(mmPriv, goodSighash)

	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, goodRebTx, 1, rebPrev, wire.TxWitness{strangerSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(goodProof)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject unauthorized stranger signature (C1)")
	}
	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, goodRebTx, 1, rebPrev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(badCosigners)); err == nil {
		t.Fatal("expected SeriesMint.reboard to reject multi-cosigner proof")
	}
	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, goodRebTx, 1, rebPrev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(goodProof)); err != nil {
		t.Fatalf("SeriesMint.reboard valid keeperA proof failed: %v", err)
	}
	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, goodRebTx, 1, rebPrev, wire.TxWitness{keeperBSig.Serialize(), int64Bytes(1)}, arkade.WithIntentMessage(goodProof)); err != nil {
		t.Fatalf("SeriesMint.reboard valid keeperB proof failed: %v", err)
	}
	if err := execArkadeLeaf(t, mint0, "reboard", "reboard", cfg.operatorKey, goodRebTx, 1, rebPrev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(deleteProof)); err != nil {
		t.Fatalf("SeriesMint.reboard valid keeperA delete proof failed: %v", err)
	}
}

// Phase 4 VM verification: negative DIA/quorum cases (wrong DIA signer, duplicate/reversed oracle indices,
// early/late DIA sample timestamps, premature wall clock), SeriesOpenIntent cancel + cancelCltv locktime,
// and SeriesVault + SeriesMint 2-of-2 guardian emergencySweep CSV delay and multisig enforcement.
func TestSeriesMaturityNegativeCancelCltvAndEmergencySweep(t *testing.T) {
	opPriv := privKeyFromByte(11)
	oracleAPriv := privKeyFromByte(12)
	oracleBPriv := privKeyFromByte(13)
	oracleCPriv := privKeyFromByte(14)
	backupAPriv := privKeyFromByte(15)
	backupBPriv := privKeyFromByte(16)
	keeperAPriv := privKeyFromByte(19)
	keeperBPriv := privKeyFromByte(20)
	userPriv := privKeyFromByte(17)
	strangerPriv := privKeyFromByte(21)

	cfg := operatorConfig{
		operatorKey:       opPriv.PubKey(),
		operatorExitDelay: testOperatorExitDelay,
	}
	userScript := p2trScript(xOnlyPub(userPriv))
	sweepScript := p2trScript(xOnlyPub(backupAPriv))

	ctrlAsset := makeAssetId(0xaa, 0)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	vaultArt := loadArtifact(t, "series_vault.artifact.json")
	mintArt := loadArtifact(t, "series_mint.artifact.json")
	openArt := loadArtifact(t, "series_open_intent.artifact.json")

	bindAtExpiry := func(expiry int64) (compiledContract, compiledContract) {
		vArgs := map[string][]byte{
			"kind":            int64Bytes(0),
			"strike1":         int64Bytes(2_500_000),
			"strike2":         int64Bytes(0),
			"expiry":          int64Bytes(expiry),
			"longAsset.txid":  append([]byte(nil), longAsset.Txid[:]...),
			"longAsset.gidx":  int64Bytes(int64(longAsset.Index)),
			"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...),
			"shortAsset.gidx": int64Bytes(int64(shortAsset.Index)),
			"oraclePk":        xOnlyPub(oracleAPriv),
			"oracleB":         xOnlyPub(oracleBPriv),
			"oracleC":         xOnlyPub(oracleCPriv),
			"backupPkA":       xOnlyPub(backupAPriv),
			"backupPkB":       xOnlyPub(backupBPriv),
			"keeperPkA":       xOnlyPub(keeperAPriv),
			"keeperPkB":       xOnlyPub(keeperBPriv),
			"emergencyDelay":  int64Bytes(exitSequence(testEmergencyDelay)),
		}
		vault := compileArtifact(t, vaultArt, vArgs, cfg)
		mArgs := map[string][]byte{
			"controlAsset.txid":   append([]byte(nil), ctrlAsset.Txid[:]...),
			"controlAsset.gidx":   int64Bytes(int64(ctrlAsset.Index)),
			"longAsset.txid":      append([]byte(nil), longAsset.Txid[:]...),
			"longAsset.gidx":      int64Bytes(int64(longAsset.Index)),
			"shortAsset.txid":     append([]byte(nil), shortAsset.Txid[:]...),
			"shortAsset.gidx":     int64Bytes(int64(shortAsset.Index)),
			"vaultScript.program": vault.pkScript[2:],
			"vaultScript.version": int64Bytes(1),
			"expiry":              int64Bytes(expiry),
			"backupPkA":           xOnlyPub(backupAPriv),
			"backupPkB":           xOnlyPub(backupBPriv),
			"keeperPkA":           xOnlyPub(keeperAPriv),
			"keeperPkB":           xOnlyPub(keeperBPriv),
			"emergencyDelay":      int64Bytes(exitSequence(testEmergencyDelay)),
		}
		mint := compileArtifact(t, mintArt, mArgs, cfg)
		return vault, mint
	}

	dia := recordedDiaPrimary // diaKey=0, expiry=1796310900, sampleTime=1796310958, cents=5295025
	qty := int64(100_000)
	wantLong := int64(52_785)
	carrier := int64(330)

	makeRedeemTx := func(v compiledContract) (*wire.MsgTx, *mockPrevOuts) {
		opV := dummyOutPoint(50, 0)
		opTok := dummyOutPoint(51, 0)
		longPkt := asset.Packet{{
			AssetId: &longAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(qty)}},
		}}
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&opV, nil, nil))
		tx.AddTxIn(wire.NewTxIn(&opTok, nil, nil))
		tx.AddTxOut(wire.NewTxOut(qty-wantLong, v.pkScript))
		tx.AddTxOut(wire.NewTxOut(wantLong+carrier, userScript))
		tx.AddTxOut(makeAssetPacketTxOut(t, longPkt))
		prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
			opV:   wire.NewTxOut(qty, v.pkScript),
			opTok: wire.NewTxOut(carrier, userScript),
		}}
		return tx, prev
	}

	makeWit := func(expiry int64, diaKey int64, i1 int64, p1 *btcec.PrivateKey, i2 int64, p2 *btcec.PrivateKey) wire.TxWitness {
		digest := fixDigest(expiry, dia.Cents, dia.SampleTime)
		s1, _ := schnorr.Sign(p1, digest)
		s2, _ := schnorr.Sign(p2, digest)
		return wire.TxWitness{
			s2.Serialize(),
			int64Bytes(i2),
			s1.Serialize(),
			int64Bytes(i1),
			mustHex(t, dia.SigHex),
			int64Bytes(diaKey),
			int64Bytes(dia.IntentExpiry),
			scriptNumBytes(mustBigInt(dia.Nonce)),
			int64Bytes(dia.SampleTime),
			scriptNumBytes(mustBigInt(dia.RawPrice)),
		}
	}

	// 1. Negative DIA & quorum checks on SeriesVault.redeemLong
	vault, mint := bindAtExpiry(dia.Expiry)
	tx, prev := makeRedeemTx(vault)
	validWit := makeWit(dia.Expiry, dia.DiaKey, 0, oracleAPriv, 1, oracleBPriv)

	// Exact boundary: wall clock at expiry + 59 MUST FAIL, at expiry + 60 MUST PASS.
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, validWit, withClock(dia.Expiry+59)); err == nil {
		t.Fatal("expected redeemLong to reject Operator clock at expiry+59 (before fixing window close)")
	}
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, validWit, withClock(dia.Expiry+60)); err != nil {
		t.Fatalf("expected redeemLong to pass at exact expiry+60: %v", err)
	}
	// Wrong DIA signer index (sig is from diaKey=0, claim diaKey=1 or out-of-range diaKey=2).
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, makeWit(dia.Expiry, 1, 0, oracleAPriv, 1, oracleBPriv), withClock(dia.Expiry+65)); err == nil {
		t.Fatal("expected redeemLong to reject wrong DIA signer index (1 instead of 0)")
	}
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, makeWit(dia.Expiry, 2, 0, oracleAPriv, 1, oracleBPriv), withClock(dia.Expiry+65)); err == nil {
		t.Fatal("expected redeemLong to reject out-of-range DIA signer index (2)")
	}
	// Duplicate oracle index (0, 0) and reversed order (1, 0).
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, makeWit(dia.Expiry, 0, 0, oracleAPriv, 0, oracleAPriv), withClock(dia.Expiry+65)); err == nil {
		t.Fatal("expected redeemLong to reject duplicate oracle quorum signer (0,0)")
	}
	if err := execArkadeLeaf(t, vault, "redeemLong", "redeemLong", cfg.operatorKey, tx, 0, prev, makeWit(dia.Expiry, 0, 1, oracleBPriv, 0, oracleAPriv), withClock(dia.Expiry+65)); err == nil {
		t.Fatal("expected redeemLong to reject unordered oracle quorum indices (1,0)")
	}
	// Early DIA print (sampleTime < expiry) and late DIA print (sampleTime > expiry + 60).
	earlyVault, _ := bindAtExpiry(dia.SampleTime + 60)
	earlyTx, earlyPrev := makeRedeemTx(earlyVault)
	if err := execArkadeLeaf(t, earlyVault, "redeemLong", "redeemLong", cfg.operatorKey, earlyTx, 0, earlyPrev, makeWit(dia.SampleTime+60, 0, 0, oracleAPriv, 1, oracleBPriv), withClock(dia.SampleTime+125)); err == nil {
		t.Fatal("expected redeemLong to reject early DIA print (sampleTime < expiry)")
	}
	lateVault, _ := bindAtExpiry(dia.SampleTime - 61)
	lateTx, latePrev := makeRedeemTx(lateVault)
	if err := execArkadeLeaf(t, lateVault, "redeemLong", "redeemLong", cfg.operatorKey, lateTx, 0, latePrev, makeWit(dia.SampleTime-61, 0, 0, oracleAPriv, 1, oracleBPriv), withClock(dia.SampleTime+10)); err == nil {
		t.Fatal("expected redeemLong to reject late DIA print (sampleTime > expiry + 60)")
	}

	// 2. SeriesOpenIntent cancel (wall clock) & cancelCltv (CLTV Tapscript + tweaked operator signature)
	deadline := dia.Expiry - 3600
	openIntent := compileArtifact(t, openArt, map[string][]byte{
		"userPk":               xOnlyPub(userPriv),
		"userScript.program":   userScript[2:],
		"userScript.version":   int64Bytes(1),
		"mintScript.program":   mint.pkScript[2:],
		"mintScript.version":   int64Bytes(1),
		"vaultScript.program":  vault.pkScript[2:],
		"vaultScript.version":  int64Bytes(1),
		"payoutScript.program": userScript[2:],
		"payoutScript.version": int64Bytes(1),
		"longAsset.txid":       append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":      append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":      int64Bytes(int64(shortAsset.Index)),
		"collateral":           int64Bytes(50_000),
		"payoutAmount":         int64Bytes(20_000),
		"payoutAsset.txid":     make([]byte, 32),
		"payoutAsset.gidx":     int64Bytes(0),
		"payoutAssetAmount":    int64Bytes(0),
		"deadline":             int64Bytes(deadline),
	}, cfg)

	opOpen := dummyOutPoint(60, 0)
	cancelTx := wire.NewMsgTx(3)
	cancelTx.LockTime = uint32(deadline)
	cancelIn := wire.NewTxIn(&opOpen, nil, nil)
	cancelIn.Sequence = 0xfffffffe
	cancelTx.AddTxIn(cancelIn)
	cancelTx.AddTxOut(wire.NewTxOut(50_000+carrier, userScript))
	cancelPrevMap := map[wire.OutPoint]*wire.TxOut{
		opOpen: wire.NewTxOut(50_000+carrier, openIntent.pkScript),
	}
	cancelPrev := &mockPrevOuts{outputs: cancelPrevMap}

	if err := execArkadeLeaf(t, openIntent, "cancel", "cancel", cfg.operatorKey, cancelTx, 0, cancelPrev, nil, withClock(deadline-1)); err == nil {
		t.Fatal("expected SeriesOpenIntent.cancel to fail before deadline")
	}
	if err := execArkadeLeaf(t, openIntent, "cancel", "cancel", cfg.operatorKey, cancelTx, 0, cancelPrev, nil, withClock(deadline)); err != nil {
		t.Fatalf("expected SeriesOpenIntent.cancel to pass at deadline: %v", err)
	}
	skimCancel := cancelTx.Copy()
	skimCancel.TxOut[0].Value = 50_000 // attempts to skim borrower's 330-sat carrier
	if err := execArkadeLeaf(t, openIntent, "cancel", "cancel", cfg.operatorKey, skimCancel, 0, cancelPrev, nil, withClock(deadline)); err == nil {
		t.Fatal("expected SeriesOpenIntent.cancel to reject skimming borrower carrier sats")
	}

	// Verify cancelCltv Tapscript leaf in btcd/txscript (CLTV locktime + tweaked operator key).
	tweakedOpPriv := arkade.ComputeArkadeScriptPrivateKey(opPriv, arkade.ArkadeScriptHash(openIntent.arkadeScripts["cancelAuto"]))
	signTapLeaf := func(txToSign *wire.MsgTx, leaf []byte, priv *btcec.PrivateKey, prevs map[wire.OutPoint]*wire.TxOut) []byte {
		fetcher := txscript.NewMultiPrevOutFetcher(prevs)
		sigHashes := txscript.NewTxSigHashes(txToSign, fetcher)
		h, err := txscript.CalcTapscriptSignaturehash(sigHashes, txscript.SigHashDefault, txToSign, 0, fetcher, txscript.NewBaseTapLeaf(leaf))
		if err != nil {
			t.Fatalf("tapscript sighash: %v", err)
		}
		sig, err := schnorr.Sign(priv, h)
		if err != nil {
			t.Fatalf("schnorr sign: %v", err)
		}
		return sig.Serialize()
	}

	earlyCltvTx := cancelTx.Copy()
	earlyCltvTx.LockTime = uint32(deadline - 1)
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", earlyCltvTx, 0, cancelPrevMap, wire.TxWitness{signTapLeaf(earlyCltvTx, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrevMap)}); err == nil {
		t.Fatal("expected cancelCltv tapscript to reject nLockTime < deadline")
	}
	disabledCltvTx := cancelTx.Copy()
	disabledCltvTx.TxIn[0].Sequence = wire.MaxTxInSequenceNum
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", disabledCltvTx, 0, cancelPrevMap, wire.TxWitness{signTapLeaf(disabledCltvTx, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrevMap)}); err == nil {
		t.Fatal("expected cancelCltv tapscript to reject final sequence (CLTV disabled)")
	}
	if err := execTapscriptLeaf(t, openIntent, "cancelCltv", cancelTx, 0, cancelPrevMap, wire.TxWitness{signTapLeaf(cancelTx, openIntent.leafScripts["cancelCltv"], tweakedOpPriv, cancelPrevMap)}); err != nil {
		t.Fatalf("expected cancelCltv tapscript to pass at deadline with tweaked operator sig: %v", err)
	}

	// 3. Emergency 2-of-2 guardian recovery (`emergencySweep`) on BOTH SeriesVault AND SeriesMint!
	for _, tc := range []struct {
		name     string
		contract compiledContract
		amount   int64
	}{
		{"SeriesVault", vault, qty},
		{"SeriesMint", mint, carrier},
	} {
		t.Run("emergencySweep_"+tc.name, func(t *testing.T) {
			opSweep := dummyOutPoint(70, 0)
			sweepTx := wire.NewMsgTx(3)
			in := wire.NewTxIn(&opSweep, nil, nil)
			in.Sequence = uint32(exitSequence(testEmergencyDelay))
			sweepTx.AddTxIn(in)
			sweepTx.AddTxOut(wire.NewTxOut(tc.amount, sweepScript))
			prevMap := map[wire.OutPoint]*wire.TxOut{
				opSweep: wire.NewTxOut(tc.amount, tc.contract.pkScript),
			}
			leaf := tc.contract.leafScripts["emergencySweep"]

			// Before CSV delay (1 unit short of emergencyDelay) -> MUST FAIL!
			earlySweep := sweepTx.Copy()
			earlySweep.TxIn[0].Sequence = uint32(exitSequence(testEmergencyDelay) - 1)
			earlySigA := signTapLeaf(earlySweep, leaf, backupAPriv, prevMap)
			earlySigB := signTapLeaf(earlySweep, leaf, backupBPriv, prevMap)
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", earlySweep, 0, prevMap, wire.TxWitness{earlySigB, earlySigA}); err == nil {
				t.Fatalf("%s emergencySweep must reject sequence below emergencyDelay", tc.name)
			}

			// Valid CSV delay, wrong second guardian key -> MUST FAIL!
			sigA := signTapLeaf(sweepTx, leaf, backupAPriv, prevMap)
			sigB := signTapLeaf(sweepTx, leaf, backupBPriv, prevMap)
			sigStranger := signTapLeaf(sweepTx, leaf, strangerPriv, prevMap)
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{sigStranger, sigA}); err == nil {
				t.Fatalf("%s emergencySweep must reject stranger signature", tc.name)
			}
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{{}, sigA}); err == nil {
				t.Fatalf("%s emergencySweep must reject single guardian signature", tc.name)
			}

			// Valid CSV delay + both guardian signatures (witness order: [sigB, sigA] for CHECKSIGADD [backupPkA, backupPkB]) -> MUST PASS!
			if err := execTapscriptLeaf(t, tc.contract, "emergencySweep", sweepTx, 0, prevMap, wire.TxWitness{sigB, sigA}); err != nil {
				t.Fatalf("%s emergencySweep with exact delay and 2-of-2 guardians failed: %v", tc.name, err)
			}
		})
	}
}

func TestSeriesStandaloneMintFeedingOrderIntentFill(t *testing.T) {
	opPriv := privKeyFromByte(41)
	oracleAPriv := privKeyFromByte(42)
	oracleBPriv := privKeyFromByte(43)
	oracleCPriv := privKeyFromByte(44)
	backupAPriv := privKeyFromByte(45)
	backupBPriv := privKeyFromByte(46)
	keeperAPriv := privKeyFromByte(47)
	keeperBPriv := privKeyFromByte(48)
	userPriv := privKeyFromByte(49)
	mmPriv := privKeyFromByte(50)

	cfg := operatorConfig{
		operatorKey:       opPriv.PubKey(),
		operatorExitDelay: testOperatorExitDelay,
	}
	userScript := p2trScript(xOnlyPub(userPriv))
	mmScript := p2trScript(xOnlyPub(mmPriv))

	ctrlAsset := makeAssetId(0xd1, 0)
	longAsset := makeAssetId(0xd1, 1)
	shortAsset := makeAssetId(0xd1, 2)
	dummyAsset := makeAssetId(0x01, 0)

	dia := recordedDiaPrimary
	deadline := dia.Expiry - 3600
	const (
		carrier    int64 = 330
		mintQty    int64 = 250_000
		investSats int64 = 100_000
		changeSats int64 = 10_000
		closeSats  int64 = 115_000
	)

	vaultArt := loadArtifact(t, "series_vault.artifact.json")
	mintArt := loadArtifact(t, "series_mint.artifact.json")
	orderArt := loadArtifact(t, "order_intent.artifact.json")

	vault := compileArtifact(t, vaultArt, map[string][]byte{
		"kind":            int64Bytes(0),
		"strike1":         int64Bytes(5_000_000),
		"strike2":         int64Bytes(9_000_000),
		"expiry":          int64Bytes(dia.Expiry),
		"longAsset.txid":  append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":  int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx": int64Bytes(int64(shortAsset.Index)),
		"oraclePk":        xOnlyPub(oracleAPriv),
		"oracleB":         xOnlyPub(oracleBPriv),
		"oracleC":         xOnlyPub(oracleCPriv),
		"backupPkA":       xOnlyPub(backupAPriv),
		"backupPkB":       xOnlyPub(backupBPriv),
		"keeperPkA":       xOnlyPub(keeperAPriv),
		"keeperPkB":       xOnlyPub(keeperBPriv),
		"emergencyDelay":  int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	mint := compileArtifact(t, mintArt, map[string][]byte{
		"controlAsset.txid":   append([]byte(nil), ctrlAsset.Txid[:]...),
		"controlAsset.gidx":   int64Bytes(int64(ctrlAsset.Index)),
		"longAsset.txid":      append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":      int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":     append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":     int64Bytes(int64(shortAsset.Index)),
		"vaultScript.program": vault.pkScript[2:],
		"vaultScript.version": int64Bytes(1),
		"expiry":              int64Bytes(dia.Expiry),
		"backupPkA":           xOnlyPub(backupAPriv),
		"backupPkB":           xOnlyPub(backupBPriv),
		"keeperPkA":           xOnlyPub(keeperAPriv),
		"keeperPkB":           xOnlyPub(keeperBPriv),
		"emergencyDelay":      int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	// Tx 1: Standalone permissionless SeriesMint.mint (no SeriesOpenIntent), splitting Long (vout 2) & Short (vout 3)
	opMintLane := dummyOutPoint(80, 0)
	opMmFund := dummyOutPoint(81, 0)
	mintPkt := asset.Packet{
		{
			AssetId: &ctrlAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: 1}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
		},
		{
			AssetId: &longAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: uint64(mintQty)}},
		},
		{
			AssetId: &shortAsset,
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: uint64(mintQty)}},
		},
	}
	mintTx := wire.NewMsgTx(3)
	mintTx.AddTxIn(wire.NewTxIn(&opMintLane, nil, nil))
	mintTx.AddTxIn(wire.NewTxIn(&opMmFund, nil, nil))
	mintTx.AddTxOut(wire.NewTxOut(carrier, mint.pkScript))     // vout 0: tunneled mint lane
	mintTx.AddTxOut(wire.NewTxOut(mintQty, vault.pkScript))    // vout 1: pooled pure-BTC vault
	mintTx.AddTxOut(wire.NewTxOut(carrier, mmScript))          // vout 2: MM Long token carrier
	mintTx.AddTxOut(wire.NewTxOut(carrier, mmScript))          // vout 3: MM Short token carrier
	mintTx.AddTxOut(wire.NewTxOut(changeSats, mmScript))       // vout 4: MM BTC change
	mintTx.AddTxOut(makeAssetPacketTxOut(t, mintPkt))
	mintPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opMintLane: wire.NewTxOut(carrier, mint.pkScript),
		opMmFund:   wire.NewTxOut(mintQty+2*carrier+changeSats, mmScript),
	}}
	if err := execArkadeLeaf(t, mint, "mint", "mint", cfg.operatorKey, mintTx, 0, mintPrev, nil, withClock(deadline-60)); err != nil {
		t.Fatalf("standalone SeriesMint.mint failed: %v", err)
	}

	// Below MIN_MINT (9,999 < 10,000) must fail
	smallPkt := asset.Packet{
		mintPkt[0],
		{AssetId: &longAsset, Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 2, Amount: 9_999}}},
		{AssetId: &shortAsset, Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 3, Amount: 9_999}}},
	}
	smallMintTx := mintTx.Copy()
	smallMintTx.TxOut[1].Value = 9_999
	smallMintTx.TxOut[5] = makeAssetPacketTxOut(t, smallPkt)
	if err := execArkadeLeaf(t, mint, "mint", "mint", cfg.operatorKey, smallMintTx, 0, mintPrev, nil, withClock(deadline-60)); err == nil {
		t.Fatal("expected standalone SeriesMint.mint to reject mint below MIN_MINT (10,000)")
	}

	// Tx 2: User's BTC -> Long OrderIntent filled directly by the freshly minted Long output (mintTx:2)
	buyOrder := compileArtifact(t, orderArt, map[string][]byte{
		"userPk":             xOnlyPub(userPriv),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"inAsset.txid":       append([]byte(nil), dummyAsset.Txid[:]...),
		"inAsset.gidx":       int64Bytes(0),
		"inIsAsset":          int64Bytes(0),
		"totalIn":            int64Bytes(investSats),
		"outAsset.txid":      append([]byte(nil), longAsset.Txid[:]...),
		"outAsset.gidx":      int64Bytes(int64(longAsset.Index)),
		"outIsAsset":         int64Bytes(1),
		"minTotalOut":        int64Bytes(mintQty),
		"allowPartial":       int64Bytes(0),
		"minFill":            int64Bytes(investSats),
		"deadline":           int64Bytes(deadline),
	}, cfg)

	// Confirm OrderIntent.fill cannot sit at vin 1 alongside SeriesMint.mint at vin 0
	if err := execArkadeLeaf(t, buyOrder, "fill", "fill", cfg.operatorKey, mintTx, 1, mintPrev, nil, withClock(deadline-60)); err == nil {
		t.Fatal("expected OrderIntent.fill at activeInputIndex == 1 to fail")
	}

	opBuyOrder := dummyOutPoint(82, 0)
	opMintedLong := wire.OutPoint{Hash: mintTx.TxHash(), Index: 2}
	fillPkt := asset.Packet{{
		AssetId: &longAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(mintQty)}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: uint64(mintQty)}},
	}}
	fillTx := wire.NewMsgTx(3)
	fillTx.AddTxIn(wire.NewTxIn(&opBuyOrder, nil, nil))
	fillTx.AddTxIn(wire.NewTxIn(&opMintedLong, nil, nil))
	fillTx.AddTxOut(wire.NewTxOut(carrier, userScript))    // vout 0: user receives Long tokens
	fillTx.AddTxOut(wire.NewTxOut(investSats, mmScript))   // vout 1: MM recovers user's BTC investment
	fillTx.AddTxOut(makeAssetPacketTxOut(t, fillPkt))
	fillPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opBuyOrder:   wire.NewTxOut(investSats, buyOrder.pkScript),
		opMintedLong: mintTx.TxOut[2],
	}}
	if err := execArkadeLeaf(t, buyOrder, "fill", "fill", cfg.operatorKey, fillTx, 0, fillPrev, nil, withClock(deadline-30)); err != nil {
		t.Fatalf("OrderIntent.fill fed by standalone SeriesMint output failed: %v", err)
	}

	// Shorting user by 1 Long token must fail
	shortFillTx := fillTx.Copy()
	shortFillTx.TxOut[2] = makeAssetPacketTxOut(t, asset.Packet{{
		AssetId: &longAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(mintQty)}},
		Outputs: []asset.AssetOutput{
			{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: uint64(mintQty - 1)},
			{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: 1},
		},
	}})
	if err := execArkadeLeaf(t, buyOrder, "fill", "fill", cfg.operatorKey, shortFillTx, 0, fillPrev, nil, withClock(deadline-30)); err == nil {
		t.Fatal("expected OrderIntent.fill to reject delivering fewer Long tokens than minTotalOut")
	}

	// Tx 3 & 4: User early-closes Long -> BTC via OrderIntent, then MM burns Long + Short on SeriesVault
	sellOrder := compileArtifact(t, orderArt, map[string][]byte{
		"userPk":             xOnlyPub(userPriv),
		"userScript.program": userScript[2:],
		"userScript.version": int64Bytes(1),
		"inAsset.txid":       append([]byte(nil), longAsset.Txid[:]...),
		"inAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"inIsAsset":          int64Bytes(1),
		"totalIn":            int64Bytes(mintQty),
		"outAsset.txid":      append([]byte(nil), dummyAsset.Txid[:]...),
		"outAsset.gidx":      int64Bytes(0),
		"outIsAsset":         int64Bytes(0),
		"minTotalOut":        int64Bytes(closeSats),
		"allowPartial":       int64Bytes(0),
		"minFill":            int64Bytes(mintQty),
		"deadline":           int64Bytes(deadline),
	}, cfg)
	opSellOrder := dummyOutPoint(83, 0)
	opMmCloseBtc := dummyOutPoint(84, 0)
	closePkt := asset.Packet{{
		AssetId: &longAsset,
		Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 0, Amount: uint64(mintQty)}},
		Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 1, Amount: uint64(mintQty)}},
	}}
	closeTx := wire.NewMsgTx(3)
	closeTx.AddTxIn(wire.NewTxIn(&opSellOrder, nil, nil))
	closeTx.AddTxIn(wire.NewTxIn(&opMmCloseBtc, nil, nil))
	closeTx.AddTxOut(wire.NewTxOut(closeSats+carrier, userScript)) // user receives BTC payout + returned 330-sat carrier
	closeTx.AddTxOut(wire.NewTxOut(carrier, mmScript))             // MM receives Long tokens
	closeTx.AddTxOut(makeAssetPacketTxOut(t, closePkt))
	closePrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opSellOrder:  wire.NewTxOut(carrier, sellOrder.pkScript),
		opMmCloseBtc: wire.NewTxOut(closeSats+carrier, mmScript),
	}}
	if err := execArkadeLeaf(t, sellOrder, "fill", "fill", cfg.operatorKey, closeTx, 0, closePrev, nil, withClock(deadline-20)); err != nil {
		t.Fatalf("early-close OrderIntent.fill (Long -> BTC) failed: %v", err)
	}

	opVault := wire.OutPoint{Hash: mintTx.TxHash(), Index: 1}
	opClosedLong := wire.OutPoint{Hash: closeTx.TxHash(), Index: 1}
	opMintedShort := wire.OutPoint{Hash: mintTx.TxHash(), Index: 3}
	burnPkt := asset.Packet{
		{AssetId: &longAsset, Inputs: []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(mintQty)}}},
		{AssetId: &shortAsset, Inputs: []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 2, Amount: uint64(mintQty)}}},
	}
	burnTx := wire.NewMsgTx(3)
	burnTx.AddTxIn(wire.NewTxIn(&opVault, nil, nil))
	burnTx.AddTxIn(wire.NewTxIn(&opClosedLong, nil, nil))
	burnTx.AddTxIn(wire.NewTxIn(&opMintedShort, nil, nil))
	burnTx.AddTxOut(wire.NewTxOut(mintQty+2*carrier, mmScript))
	burnTx.AddTxOut(makeAssetPacketTxOut(t, burnPkt))
	burnPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opVault:       mintTx.TxOut[1],
		opClosedLong:  closeTx.TxOut[1],
		opMintedShort: mintTx.TxOut[3],
	}}
	if err := execArkadeLeaf(t, vault, "burn", "burn", cfg.operatorKey, burnTx, 0, burnPrev, nil, withClock(deadline-10)); err != nil {
		t.Fatalf("SeriesVault.burn after standalone mint + early close failed: %v", err)
	}
}
