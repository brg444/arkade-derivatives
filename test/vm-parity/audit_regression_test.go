package contractstest

import (
	"fmt"
	"math/big"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/wire/v2"
)

// canonicalIntent mirrors arkd-signer parser.go: Decode into RegisterMessage then Encode.
func canonicalIntent(t *testing.T, raw string) (string, error) {
	t.Helper()
	var m intent.RegisterMessage
	if err := m.Decode(raw); err != nil {
		return "", err
	}
	return m.Encode()
}

func buildSeriesVaultForAudit(t *testing.T) (compiledContract, operatorConfig, *btcec.PrivateKey, *btcec.PrivateKey) {
	opPriv := privKeyFromByte(11)
	keeperAPriv := privKeyFromByte(19)
	keeperBPriv := privKeyFromByte(20)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	vArgs := map[string][]byte{
		"kind":            int64Bytes(0),
		"strike1":         int64Bytes(2_500_000),
		"strike2":         int64Bytes(0),
		"expiry":          int64Bytes(recordedDiaPrimary.Expiry),
		"longAsset.txid":  append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":  int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid": append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx": int64Bytes(int64(shortAsset.Index)),
		"oraclePk":        xOnlyPub(privKeyFromByte(12)),
		"oracleB":         xOnlyPub(privKeyFromByte(13)),
		"oracleC":         xOnlyPub(privKeyFromByte(14)),
		"backupPkA":       xOnlyPub(privKeyFromByte(15)),
		"backupPkB":       xOnlyPub(privKeyFromByte(16)),
		"keeperPkA":       xOnlyPub(keeperAPriv),
		"keeperPkB":       xOnlyPub(keeperBPriv),
		"emergencyDelay":  int64Bytes(exitSequence(testEmergencyDelay)),
	}
	return compileArtifact(t, loadArtifact(t, "series_vault.artifact.json"), vArgs, cfg), cfg, keeperAPriv, keeperBPriv
}

// Audit regression C1 + L6: unauthorized stranger cannot register SeriesVault.reboard,
// while authorized keepers succeed on canonical register/delete messages and smuggling is blocked.
func TestAudit_ReboardC1AndCanonicalization(t *testing.T) {
	vault, cfg, keeperAPriv, keeperBPriv := buildSeriesVaultForAudit(t)
	strangerPriv := privKeyFromByte(99)
	toSpend := dummyOutPoint(40, 0)
	vaultOp := dummyOutPoint(41, 0)
	prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, vault.pkScript),
		vaultOp: wire.NewTxOut(1_000_000, vault.pkScript),
	}}
	proof := wire.NewMsgTx(2)
	proof.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	proof.AddTxIn(wire.NewTxIn(&vaultOp, nil, nil))
	proof.AddTxOut(wire.NewTxOut(1_000_000, vault.pkScript))

	sighash := mustArkadeSighash(t, proof, prev, 1, vault.leafScripts["reboard"])
	keeperASig, _ := schnorr.Sign(keeperAPriv, sighash)
	keeperBSig, _ := schnorr.Sign(keeperBPriv, sighash)
	strangerSig, _ := schnorr.Sign(strangerPriv, sighash)

	cosigner := "03" + "ee" + fmt.Sprintf("%062x", 7)
	validRaw := `{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["` + cosigner + `"]}`
	validCanon, err := canonicalIntent(t, validRaw)
	if err != nil {
		t.Fatalf("canonical: %v", err)
	}

	// C1: stranger signature or empty witness MUST be rejected
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, nil, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected unsigned reboard to fail (C1)")
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{strangerSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected stranger-signed reboard to fail (C1)")
	}

	// Both authorized keepers pass on canonical register and delete proofs
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err != nil {
		t.Fatalf("keeperA reboard failed: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{keeperBSig.Serialize(), int64Bytes(1)}, arkade.WithIntentMessage(validCanon)); err != nil {
		t.Fatalf("keeperB reboard failed: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(`{"type":"delete","expire_at":0}`)); err != nil {
		t.Fatalf("keeperA delete proof failed: %v", err)
	}

	// Smuggled duplicate cosigners and canonicalized case-folded onchain_output_indexes are rejected
	dupCanon, err := canonicalIntent(t, `{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["`+cosigner+`"],"cosigners_public_keys":["`+cosigner+`","02`+fmt.Sprintf("%064x", 9)+`"]}`)
	if err != nil {
		t.Fatalf("dup canon: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(dupCanon)); err == nil {
		t.Fatal("expected duplicate-key cosigner smuggling to fail")
	}

	caseFoldCanon, err := canonicalIntent(t, `{"type":"register","onchain_output_indexes":[],"ONCHAIN_OUTPUT_INDEXES":[0],"valid_at":0,"expire_at":0,"cosigners_public_keys":["`+cosigner+`"]}`)
	if err != nil {
		t.Fatalf("caseFold canon: %v", err)
	}
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{keeperASig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(caseFoldCanon)); err == nil {
		t.Fatal("expected canonicalized ONCHAIN_OUTPUT_INDEXES smuggling to fail")
	}
}

// Audit regression: OptionVault kinds 1-6 at extreme boundaries match exact big.Int model
// and keep max intermediate strictly below 2^63.
func TestAudit_BilateralKinds1To6Extremes(t *testing.T) {
	opPriv := privKeyFromByte(1)
	writerPriv := privKeyFromByte(2)
	holderPriv := privKeyFromByte(3)
	oracleAPriv := privKeyFromByte(4)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}
	writerScript := p2trScript(xOnlyPub(writerPriv))
	holderScript := p2trScript(xOnlyPub(holderPriv))
	dia := recordedDiaPrimary
	st := dia.Cents
	const qmax = int64(1_000_000_000)
	const pmax = int64(1_000_000_000)

	cases := []struct {
		name                     string
		kind, strike, limit, col int64
	}{
		{"k4_strike_minus_limit_2", 4, st + 1, st - 1, qmax},
		{"k4_limit_1_strike_pmax", 4, pmax, 1, qmax},
		{"k4_strike_eq_st", 4, st, st - 1, qmax},
		{"k5_limit_minus_strike_1", 5, st - 1, st, qmax},
		{"k5_limit_pmax", 5, st - 1, pmax, qmax},
		{"k2_spread_2", 2, st + 1, st - 1, qmax},
		{"k3_spread_2", 3, st - 1, st + 1, qmax},
		{"k6_straddle_at_st", 6, st, st, qmax},
		{"k1_deep_itm", 1, pmax, 0, qmax},
	}
	maxIntermediate := new(big.Int)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ph, inter := auditModelHolderPayoff(tc.kind, st, tc.strike, tc.limit, tc.col)
			if inter.Cmp(maxIntermediate) > 0 {
				maxIntermediate.Set(inter)
			}
			vArgs := map[string][]byte{
				"kind": int64Bytes(tc.kind), "writerPk": xOnlyPub(writerPriv), "holderPk": xOnlyPub(holderPriv),
				"writerScript.program": writerScript[2:], "writerScript.version": int64Bytes(1),
				"holderScript.program": holderScript[2:], "holderScript.version": int64Bytes(1),
				"strike": int64Bytes(tc.strike), "limit": int64Bytes(tc.limit), "collateral": int64Bytes(tc.col),
				"premium": int64Bytes(1000), "expiry": int64Bytes(dia.Expiry),
				"oraclePk": xOnlyPub(oracleAPriv), "oracleB": xOnlyPub(privKeyFromByte(5)), "oracleC": xOnlyPub(privKeyFromByte(6)),
				"backupPk": xOnlyPub(privKeyFromByte(7)), "voidAfter": int64Bytes(604_800),
				"fallbackDelay": int64Bytes(exitSequence(testFallbackDelay)), "finalExitDelay": int64Bytes(exitSequence(testFinalExitDelay)),
			}
			vault := compileArtifact(t, loadArtifact(t, "option_vault.artifact.json"), vArgs, cfg)
			sigA, _ := schnorr.Sign(oracleAPriv, fixDigest(dia.Expiry, dia.Cents, dia.SampleTime))
			wit := wire.TxWitness{
				sigA.Serialize(), mustHex(t, dia.SigHex), int64Bytes(dia.DiaKey), int64Bytes(dia.IntentExpiry),
				scriptNumBytes(mustBigInt(dia.Nonce)), int64Bytes(dia.SampleTime), scriptNumBytes(mustBigInt(dia.RawPrice)),
			}
			op := dummyOutPoint(10, 0)
			tx := wire.NewMsgTx(3)
			tx.AddTxIn(wire.NewTxIn(&op, nil, nil))
			w := tc.col - ph
			switch {
			case ph <= 330:
				tx.AddTxOut(wire.NewTxOut(tc.col, writerScript))
			case w <= 330:
				tx.AddTxOut(wire.NewTxOut(tc.col, holderScript))
			default:
				tx.AddTxOut(wire.NewTxOut(ph, holderScript))
				tx.AddTxOut(wire.NewTxOut(w, writerScript))
			}
			prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op: wire.NewTxOut(tc.col, vault.pkScript)}}
			if err := execArkadeLeaf(t, vault, "settle", "settle", cfg.operatorKey, tx, 0, prev, wit, withClock(dia.Expiry+65)); err != nil {
				t.Fatalf("settle with exact model payout %d failed: %v", ph, err)
			}
			if ph > 330 && w > 330 {
				bad := tx.Copy()
				bad.TxOut[0].Value = ph + 1
				bad.TxOut[1].Value = w - 1
				if err := execArkadeLeaf(t, vault, "settle", "settle", cfg.operatorKey, bad, 0, prev, wit, withClock(dia.Expiry+65)); err == nil {
					t.Fatal("holder over-claim by 1 sat accepted")
				}
			}
		})
	}
	limit63 := new(big.Int).Lsh(big.NewInt(1), 63)
	if maxIntermediate.Cmp(limit63) >= 0 {
		t.Fatalf("intermediate %s exceeds int64", maxIntermediate)
	}
}

func auditModelHolderPayoff(kind, st, strike, limit, col int64) (int64, *big.Int) {
	B := big.NewInt
	mx := new(big.Int)
	track := func(v *big.Int) {
		if v.CmpAbs(mx) > 0 {
			mx.Set(v)
		}
	}
	mulDiv := func(a, b, c *big.Int) *big.Int {
		p := new(big.Int).Mul(a, b)
		track(p)
		return new(big.Int).Quo(p, c)
	}
	c := B(col)
	ph := new(big.Int)
	switch kind {
	case 1:
		if st < strike {
			ph = mulDiv(c, B(strike-st), B(st))
		}
	case 2:
		if st <= limit {
			ph = c
		} else if st < strike {
			ph = mulDiv(c, B(strike-st), B(strike-limit))
		}
	case 3:
		if st >= limit {
			ph = c
		} else if st > strike {
			ph = mulDiv(c, B(st-strike), B(limit-strike))
		}
	case 4:
		if st <= limit {
			ph = c
		} else if st < strike {
			n := mulDiv(c, B(limit), B(strike-limit))
			ph = mulDiv(n, B(strike-st), B(st))
		}
	case 5:
		if st > strike {
			capP := st
			if capP > limit {
				capP = limit
			}
			n := mulDiv(c, B(limit), B(limit-strike))
			ph = mulDiv(n, B(capP-strike), B(st))
		}
	case 6:
		if st < strike {
			ph = mulDiv(c, B(strike-st), B(st))
		} else if st > limit {
			ph = mulDiv(c, B(st-limit), B(st))
		}
	}
	if ph.Cmp(c) > 0 {
		ph = c
	}
	return ph.Int64(), mx
}

// Audit regression L3: OptionIntent Side 1 rejects sub-dust overpay (1..330 sats) so solver cannot pocket user change.
func TestAudit_OptionIntentRejectsSubdustChangeL3(t *testing.T) {
	opPriv := privKeyFromByte(1)
	writerPriv := privKeyFromByte(2)
	holderPriv := privKeyFromByte(3)
	payoutPriv := privKeyFromByte(8)
	cfg := operatorConfig{operatorKey: opPriv.PubKey(), operatorExitDelay: testOperatorExitDelay}
	writerScript := p2trScript(xOnlyPub(writerPriv))
	holderScript := p2trScript(xOnlyPub(holderPriv))
	payoutScript := p2trScript(xOnlyPub(payoutPriv))
	vaultScript := p2trScript(xOnlyPub(privKeyFromByte(9)))

	const (
		collateral int64 = 100_000
		premium    int64 = 48_000
		payout     int64 = 52_000
		deadline   int64 = 1_750_000_600
	)
	intentArt := loadArtifact(t, "option_intent.artifact.json")
	intentC := compileArtifact(t, intentArt, map[string][]byte{
		"userPk": xOnlyPub(holderPriv), "userScript.program": holderScript[2:], "userScript.version": int64Bytes(1),
		"solverScript.program": writerScript[2:], "solverScript.version": int64Bytes(1),
		"optionScript.program": vaultScript[2:], "optionScript.version": int64Bytes(1),
		"payoutScript.program": payoutScript[2:], "payoutScript.version": int64Bytes(1),
		"side": int64Bytes(1), "fundingMode": int64Bytes(1),
		"collateral": int64Bytes(collateral), "premium": int64Bytes(premium),
		"payoutAmount": int64Bytes(payout), "deadline": int64Bytes(deadline),
	}, cfg)

	iop := dummyOutPoint(60, 0)
	mmOp := dummyOutPoint(61, 0)
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&iop, nil, nil))
	tx.AddTxIn(wire.NewTxIn(&mmOp, nil, nil))
	tx.AddTxOut(wire.NewTxOut(payout, payoutScript))
	tx.AddTxOut(wire.NewTxOut(collateral, vaultScript))
	tx.AddTxOut(wire.NewTxOut(200, writerScript)) // solver tries to pocket 200 sats of user overpay

	subdustPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		iop:  wire.NewTxOut(collateral+200, intentC.pkScript),
		mmOp: wire.NewTxOut(payout, writerScript),
	}}
	if err := execArkadeLeaf(t, intentC, "finalize", "finalize", cfg.operatorKey, tx, 0, subdustPrev, nil, withClock(deadline-10)); err == nil {
		t.Fatal("expected OptionIntent.finalize to reject 200-sat sub-dust overpay (L3)")
	}
}

// Audit regression L2: SeriesVault preserves pooled solvency by refusing a sub-dust remainder (< 330 sats)
// so a partial burner cannot steal another holder's remaining sats.
func TestAudit_SeriesVaultSubdustRemainderSolvencyL2(t *testing.T) {
	vault, cfg, _, _ := buildSeriesVaultForAudit(t)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	opV := dummyOutPoint(50, 0)
	opTok := dummyOutPoint(51, 0)
	burnQty := int64(10_000)
	vaultVal := burnQty + 100 // 100 sats belong to another circulating token holder

	mk := func(rem int64) *wire.MsgTx {
		pkt := makeAssetPacketTxOut(t, asset.Packet{
			{AssetId: &longAsset, Inputs: []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(burnQty)}}},
			{AssetId: &shortAsset, Inputs: []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: uint64(burnQty)}}},
		})
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&opV, nil, nil))
		tx.AddTxIn(wire.NewTxIn(&opTok, nil, nil))
		tx.AddTxOut(wire.NewTxOut(rem, vault.pkScript))
		tx.AddTxOut(wire.NewTxOut(burnQty, p2trScript(xOnlyPub(privKeyFromByte(30)))))
		tx.AddTxOut(pkt)
		return tx
	}
	prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		opV:   wire.NewTxOut(vaultVal, vault.pkScript),
		opTok: wire.NewTxOut(1_000, p2trScript(xOnlyPub(privKeyFromByte(30)))),
	}}
	if err := execArkadeLeaf(t, vault, "burn", "burn", cfg.operatorKey, mk(100), 0, prev, nil, withClock(recordedDiaPrimary.Expiry-10)); err == nil {
		t.Fatal("expected 100-sat sub-dust remainder to be rejected")
	}
	if err := execArkadeLeaf(t, vault, "burn", "burn", cfg.operatorKey, mk(330), 0, prev, nil, withClock(recordedDiaPrimary.Expiry-10)); err != nil {
		t.Fatalf("330-sat topped-up remainder failed: %v", err)
	}
}

// Phase-3 regression P3-2: SeriesVault.reboard and SeriesMint.reboard accept a trailing keeper
// fee-funding input (vin N+1) with optional change output (vout N) paying positive intent fees
// without altering any contract artifact, while still rejecting any fee deducted from vout 0.
func TestPhase3_ReboardWithTrailingFeeInput(t *testing.T) {
	vault, cfg, keeperAPriv, _ := buildSeriesVaultForAudit(t)
	keeperFeeScript := p2trScript(xOnlyPub(privKeyFromByte(44)))
	cosigner := "03" + "ee" + fmt.Sprintf("%062x", 8)
	validCanon, err := canonicalIntent(t, `{"type":"register","onchain_output_indexes":[],"valid_at":0,"expire_at":0,"cosigners_public_keys":["`+cosigner+`"]}`)
	if err != nil {
		t.Fatalf("canonical: %v", err)
	}

	toSpend := dummyOutPoint(70, 0)
	vaultOp := dummyOutPoint(71, 0)
	feeOp := dummyOutPoint(72, 0)
	prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, vault.pkScript),
		vaultOp: wire.NewTxOut(1_000_000, vault.pkScript),
		feeOp:   wire.NewTxOut(5_000, keeperFeeScript),
	}}

	// SeriesVault.reboard with trailing fee input paying 1_000 sats fee (4_000 change)
	proof := wire.NewMsgTx(2)
	proof.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	proof.AddTxIn(wire.NewTxIn(&vaultOp, nil, nil))
	proof.AddTxIn(wire.NewTxIn(&feeOp, nil, nil))
	proof.AddTxOut(wire.NewTxOut(1_000_000, vault.pkScript)) // exact vault tunnel at vout 0
	proof.AddTxOut(wire.NewTxOut(4_000, keeperFeeScript))    // keeper fee change at vout 1 -> 1_000 sat fee
	sighash := mustArkadeSighash(t, proof, prev, 1, vault.leafScripts["reboard"])
	sig, _ := schnorr.Sign(keeperAPriv, sighash)
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, proof, 1, prev, wire.TxWitness{sig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err != nil {
		t.Fatalf("SeriesVault.reboard with trailing fee input failed: %v", err)
	}

	// Negative check: deducting even 1 sat from vout 0 MUST still fail
	shortVault := wire.NewMsgTx(2)
	shortVault.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	shortVault.AddTxIn(wire.NewTxIn(&vaultOp, nil, nil))
	shortVault.AddTxOut(wire.NewTxOut(999_999, vault.pkScript))
	shortSig, _ := schnorr.Sign(keeperAPriv, mustArkadeSighash(t, shortVault, prev, 1, vault.leafScripts["reboard"]))
	if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, shortVault, 1, prev, wire.TxWitness{shortSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err == nil {
		t.Fatal("expected fee deduction from SeriesVault vout 0 to be rejected")
	}

	// SeriesMint.reboard with controlAsset on vin 1 -> vout 0 + trailing pure-BTC fee input at vin 2 -> change at vout 1
	ctrlAsset := makeAssetId(0xaa, 0)
	longAsset := makeAssetId(0xaa, 1)
	shortAsset := makeAssetId(0xaa, 2)
	mintC := compileArtifact(t, loadArtifact(t, "series_mint.artifact.json"), map[string][]byte{
		"controlAsset.txid":    append([]byte(nil), ctrlAsset.Txid[:]...),
		"controlAsset.gidx":    int64Bytes(int64(ctrlAsset.Index)),
		"longAsset.txid":       append([]byte(nil), longAsset.Txid[:]...),
		"longAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":      append([]byte(nil), shortAsset.Txid[:]...),
		"shortAsset.gidx":      int64Bytes(int64(shortAsset.Index)),
		"vaultScript.program":  vault.pkScript[2:],
		"vaultScript.version":  int64Bytes(1),
		"expiry":               int64Bytes(recordedDiaPrimary.Expiry),
		"backupPkA":            xOnlyPub(privKeyFromByte(15)),
		"backupPkB":            xOnlyPub(privKeyFromByte(16)),
		"keeperPkA":            xOnlyPub(keeperAPriv),
		"keeperPkB":            xOnlyPub(privKeyFromByte(20)),
		"emergencyDelay":       int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	mintOp := dummyOutPoint(73, 0)
	mintPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
		toSpend: wire.NewTxOut(0, mintC.pkScript),
		mintOp:  wire.NewTxOut(330, mintC.pkScript),
		feeOp:   wire.NewTxOut(5_000, keeperFeeScript),
	}}
	ctrlPkt := makeAssetPacketTxOut(t, asset.Packet{
		{
			AssetId: &ctrlAsset,
			Inputs:  []asset.AssetInput{{Type: asset.AssetInputTypeLocal, Vin: 1, Amount: 1}},
			Outputs: []asset.AssetOutput{{Type: asset.AssetOutputTypeLocal, Vout: 0, Amount: 1}},
		},
	})
	mintProof := wire.NewMsgTx(2)
	mintProof.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
	mintProof.AddTxIn(wire.NewTxIn(&mintOp, nil, nil))
	mintProof.AddTxIn(wire.NewTxIn(&feeOp, nil, nil))
	mintProof.AddTxOut(wire.NewTxOut(330, mintC.pkScript))
	mintProof.AddTxOut(wire.NewTxOut(4_000, keeperFeeScript))
	mintProof.AddTxOut(ctrlPkt)
	mintSig, _ := schnorr.Sign(keeperAPriv, mustArkadeSighash(t, mintProof, mintPrev, 1, mintC.leafScripts["reboard"]))
	if err := execArkadeLeaf(t, mintC, "reboard", "reboard", cfg.operatorKey, mintProof, 1, mintPrev, wire.TxWitness{mintSig.Serialize(), int64Bytes(0)}, arkade.WithIntentMessage(validCanon)); err != nil {
		t.Fatalf("SeriesMint.reboard with trailing fee input failed: %v", err)
	}
}
