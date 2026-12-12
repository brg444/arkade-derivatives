package contractstest

import (
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/chainhash/v2"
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
