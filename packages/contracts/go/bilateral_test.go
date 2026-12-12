package contractstest

import (
	"math/big"
	"testing"

	"github.com/arkade-os/emulator/pkg/arkade"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/wire/v2"
)

func TestBilateralOptionIntentAndVaultNativeArkd(t *testing.T) {
	opPriv := privKeyFromByte(1)
	writerPriv := privKeyFromByte(2)
	holderPriv := privKeyFromByte(3)
	oracleAPriv := privKeyFromByte(4)
	oracleBPriv := privKeyFromByte(5)
	oracleCPriv := privKeyFromByte(6)
	backupPriv := privKeyFromByte(7)
	payoutPriv := privKeyFromByte(8)

	cfg := operatorConfig{
		operatorKey:       opPriv.PubKey(),
		operatorExitDelay: testOperatorExitDelay,
	}
	writerScript := p2trScript(xOnlyPub(writerPriv))
	holderScript := p2trScript(xOnlyPub(holderPriv))
	payoutScript := p2trScript(xOnlyPub(payoutPriv))

	collateral := int64(100_000)
	premium := int64(48_000)
	payout := int64(52_000)
	voidAfter := int64(604_800)

	vaultArt := loadArtifact(t, "option_vault.artifact.json")
	intentArt := loadArtifact(t, "option_intent.artifact.json")

	// 1. Test bilateral OptionVault across kind 0 (uncapped call) and kind 7 (capped collateral call),
	//    plus primary DIA settle, Tier-1 backup settle (+6h), void refund (>=7d), and native reboard.
	cases := []struct {
		name        string
		observation recordedDia
		kind        int64
		strike      int64
		limit       int64
		wantHolder  int64
	}{
		{"secondary_signer", recordedDia1, 0, 2_500_000, 0, 100_000 * (5_872_826 - 2_500_000) / 5_872_826},
		{"kind0_uncapped_call_itm", recordedDiaPrimary, 0, 2_500_000, 0, 52_785},             // floor(100000*(5295025-2500000)/5295025)
		{"kind1_inverse_put_itm", recordedDiaPrimary, 1, 7_000_000, 0, 32_199},               // floor(100000*(7000000-5295025)/5295025)
		{"kind7_capped_call_above_cap", recordedDiaPrimary, 7, 2_500_000, 4_500_000, 37_771}, // floor(100000*(4500000-2500000)/5295025)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dia := tc.observation
			vArgs := map[string][]byte{
				"kind":                 int64Bytes(tc.kind),
				"writerPk":             xOnlyPub(writerPriv),
				"holderPk":             xOnlyPub(holderPriv),
				"writerScript.program": writerScript[2:],
				"writerScript.version": int64Bytes(1),
				"holderScript.program": holderScript[2:],
				"holderScript.version": int64Bytes(1),
				"strike":               int64Bytes(tc.strike),
				"limit":                int64Bytes(tc.limit),
				"collateral":           int64Bytes(collateral),
				"premium":              int64Bytes(premium),
				"expiry":               int64Bytes(dia.Expiry),
				"oraclePk":             xOnlyPub(oracleAPriv),
				"oracleB":              xOnlyPub(oracleBPriv),
				"oracleC":              xOnlyPub(oracleCPriv),
				"backupPk":             xOnlyPub(backupPriv),
				"voidAfter":            int64Bytes(voidAfter),
				"fallbackDelay":        int64Bytes(exitSequence(testFallbackDelay)),
				"finalExitDelay":       int64Bytes(exitSequence(testFinalExitDelay)),
			}
			vault := compileArtifact(t, vaultArt, vArgs, cfg)

			// 1a. Primary DIA settle via native operator key (no emulatorKey)
			digest := fixDigest(dia.Expiry, dia.Cents, dia.SampleTime)
			sigA, err := schnorr.Sign(oracleAPriv, digest)
			if err != nil {
				t.Fatalf("sign oracleA: %v", err)
			}
			// Witness stack order: reverse of function parameters (price, time, nonce, intentExpiry, diaKey, sig, oracleSig)
			witPrimary := wire.TxWitness{
				sigA.Serialize(),
				mustHex(t, dia.SigHex),
				int64Bytes(dia.DiaKey),
				int64Bytes(dia.IntentExpiry),
				scriptNumBytes(mustBigInt(dia.Nonce)),
				int64Bytes(dia.SampleTime),
				scriptNumBytes(mustBigInt(dia.RawPrice)),
			}
			op := dummyOutPoint(10, 0)
			settleTx := wire.NewMsgTx(3)
			settleTx.AddTxIn(wire.NewTxIn(&op, nil, nil))
			settleTx.AddTxOut(wire.NewTxOut(tc.wantHolder, holderScript))
			settleTx.AddTxOut(wire.NewTxOut(collateral-tc.wantHolder, writerScript))
			prev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{op: wire.NewTxOut(collateral, vault.pkScript)}}
			if err := execArkadeLeaf(t, vault, "settle", "settle", cfg.operatorKey, settleTx, 0, prev, witPrimary, withClock(dia.Expiry+65)); err != nil {
				t.Fatalf("OptionVault.settle failed: %v", err)
			}
			// The same ECDSA signature with S reflected across the curve order is invalid in the VM.
			high := append(wire.TxWitness(nil), witPrimary...)
			high[1] = append([]byte(nil), witPrimary[1]...)
			scalar := new(big.Int).SetBytes(high[1][32:])
			scalar.Sub(btcec.S256().N, scalar).FillBytes(high[1][32:])
			if err := execArkadeLeaf(t, vault, "settle", "settle", cfg.operatorKey, settleTx, 0, prev, high, withClock(dia.Expiry+65)); err == nil {
				t.Fatal("accepted high-S DIA signature")
			}
			// Reject before expiry+60
			if err := execArkadeLeaf(t, vault, "settle", "settle", cfg.operatorKey, settleTx, 0, prev, witPrimary, withClock(dia.Expiry+59)); err == nil {
				t.Fatal("expected settle before expiry+60 to fail")
			}

			// 1b. Tier-1 DIA backup settle (after expiry + 6h) with oracleB
			sigB, err := schnorr.Sign(oracleBPriv, digest)
			if err != nil {
				t.Fatalf("sign oracleB: %v", err)
			}
			// Witness stack order: reverse of (price, time, nonce, intentExpiry, diaKey, sig, backupIdx, backupSig)
			witBackup := wire.TxWitness{
				sigB.Serialize(),
				int64Bytes(0),
				mustHex(t, dia.SigHex),
				int64Bytes(dia.DiaKey),
				int64Bytes(dia.IntentExpiry),
				scriptNumBytes(mustBigInt(dia.Nonce)),
				int64Bytes(dia.SampleTime),
				scriptNumBytes(mustBigInt(dia.RawPrice)),
			}
			if err := execArkadeLeaf(t, vault, "settleDiaBackup", "settleDiaBackup", cfg.operatorKey, settleTx, 0, prev, witBackup, withClock(dia.Expiry+21_599)); err == nil {
				t.Fatal("expected settleDiaBackup before +6h to fail")
			}
			if err := execArkadeLeaf(t, vault, "settleDiaBackup", "settleDiaBackup", cfg.operatorKey, settleTx, 0, prev, witBackup, withClock(dia.Expiry+21_600)); err != nil {
				t.Fatalf("OptionVault.settleDiaBackup at +6h failed: %v", err)
			}

			// 1c. Permissionless void refund after expiry + 7d
			refundTx := wire.NewMsgTx(3)
			refundTx.AddTxIn(wire.NewTxIn(&op, nil, nil))
			refundTx.AddTxOut(wire.NewTxOut(premium, holderScript))
			refundTx.AddTxOut(wire.NewTxOut(collateral-premium, writerScript))
			if err := execArkadeLeaf(t, vault, "refund", "refund", cfg.operatorKey, refundTx, 0, prev, nil, withClock(dia.Expiry+voidAfter-1)); err == nil {
				t.Fatal("expected refund before voidAfter to fail")
			}
			if err := execArkadeLeaf(t, vault, "refund", "refund", cfg.operatorKey, refundTx, 0, prev, nil, withClock(dia.Expiry+voidAfter)); err != nil {
				t.Fatalf("OptionVault.refund at voidAfter failed: %v", err)
			}

			// 1d. Native reboard requires authorized party signature (C1 fix), rejects stranger & multi-cosigner,
			//     and supports authenticated `delete` cleanup.
			toSpend := dummyOutPoint(11, 0)
			rebTx := wire.NewMsgTx(2)
			rebTx.AddTxIn(wire.NewTxIn(&toSpend, nil, nil))
			rebTx.AddTxIn(wire.NewTxIn(&op, nil, nil))
			rebTx.AddTxOut(wire.NewTxOut(collateral, vault.pkScript))
			rebPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
				toSpend: wire.NewTxOut(0, writerScript),
				op:      wire.NewTxOut(collateral, vault.pkScript),
			}}
			goodProof := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]}`
			deleteProof := `{"type":"delete","expire_at":0}`
			badMultiCosigner := `{"type":"register","onchain_output_indexes":[],"cosigners_public_keys":["02aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","02bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]}`
			rebSighash := mustArkadeSighash(t, rebTx, rebPrev, 1, vault.leafScripts["reboard"])
			writerRebSig, _ := schnorr.Sign(writerPriv, rebSighash)
			strangerRebSig, _ := schnorr.Sign(payoutPriv, rebSighash)
			// Witness stack order: reverse of (int partyIdx, signature partySig)
			goodRebWit := wire.TxWitness{writerRebSig.Serialize(), int64Bytes(0)}
			strangerRebWit := wire.TxWitness{strangerRebSig.Serialize(), int64Bytes(0)}

			if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, rebTx, 1, rebPrev, strangerRebWit, arkade.WithIntentMessage(goodProof)); err == nil {
				t.Fatal("expected OptionVault.reboard to reject unauthorized stranger signature (C1)")
			}
			if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, rebTx, 1, rebPrev, goodRebWit, arkade.WithIntentMessage(goodProof)); err != nil {
				t.Fatalf("OptionVault.reboard authorized single cosigner failed: %v", err)
			}
			if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, rebTx, 1, rebPrev, goodRebWit, arkade.WithIntentMessage(deleteProof)); err != nil {
				t.Fatalf("OptionVault.reboard authorized delete proof failed: %v", err)
			}
			if err := execArkadeLeaf(t, vault, "reboard", "reboard", cfg.operatorKey, rebTx, 1, rebPrev, goodRebWit, arkade.WithIntentMessage(badMultiCosigner)); err == nil {
				t.Fatal("expected OptionVault.reboard to reject multi-cosigner proof")
			}

			// 1e. OptionIntent collateral-funded advance finalize + cancel
			deadline := dia.Expiry - 3600
			iArgs := map[string][]byte{
				"userPk":               xOnlyPub(holderPriv),
				"userScript.program":   holderScript[2:],
				"userScript.version":   int64Bytes(1),
				"solverScript.program": writerScript[2:],
				"solverScript.version": int64Bytes(1),
				"optionScript.program": vault.pkScript[2:],
				"optionScript.version": int64Bytes(1),
				"payoutScript.program": payoutScript[2:],
				"payoutScript.version": int64Bytes(1),
				"side":                 int64Bytes(1),
				"fundingMode":          int64Bytes(1),
				"collateral":           int64Bytes(collateral),
				"premium":              int64Bytes(premium),
				"payoutAmount":         int64Bytes(payout),
				"deadline":             int64Bytes(deadline),
			}
			intent := compileArtifact(t, intentArt, iArgs, cfg)
			iop := dummyOutPoint(12, 0)
			mmOp := dummyOutPoint(13, 0)
			fillTx := wire.NewMsgTx(3)
			fillTx.AddTxIn(wire.NewTxIn(&iop, nil, nil))
			fillTx.AddTxIn(wire.NewTxIn(&mmOp, nil, nil))
			fillTx.AddTxOut(wire.NewTxOut(payout, payoutScript))
			fillTx.AddTxOut(wire.NewTxOut(collateral, vault.pkScript))
			fillPrev := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{
				iop:  wire.NewTxOut(collateral, intent.pkScript),
				mmOp: wire.NewTxOut(payout, writerScript),
			}}
			if err := execArkadeLeaf(t, intent, "finalize", "finalize", cfg.operatorKey, fillTx, 0, fillPrev, nil, withClock(deadline-10)); err != nil {
				t.Fatalf("OptionIntent.finalize failed: %v", err)
			}
			cancelTx := wire.NewMsgTx(3)
			cancelTx.AddTxIn(wire.NewTxIn(&iop, nil, nil))
			cancelTx.AddTxOut(wire.NewTxOut(collateral, holderScript))
			if err := execArkadeLeaf(t, intent, "cancel", "cancel", cfg.operatorKey, cancelTx, 0, fillPrev, nil, withClock(deadline)); err != nil {
				t.Fatalf("OptionIntent.cancel failed: %v", err)
			}
		})
	}
}
