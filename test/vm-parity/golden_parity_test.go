package contractstest

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/arkade-os/arkd/pkg/ark-lib/asset"
)

type goldenVectorFile struct {
	OptionVault        string `json:"OptionVault"`
	OptionIntent       string `json:"OptionIntent"`
	SeriesGenesisVault string `json:"SeriesGenesisVault"`
	SeriesVault        string `json:"SeriesVault"`
	SeriesMint         string `json:"SeriesMint"`
	SeriesOpenIntent   string `json:"SeriesOpenIntent"`
	SeriesExitIntent   string `json:"SeriesExitIntent"`
	OrderIntent        string `json:"OrderIntent"`
}

// TestGoldenNativeTaprootParity compiles all 8 native arkd v0.2 contracts from a fixed
// deterministic fixture and verifies byte-for-byte Taproot pkScript parity against the
// shared golden JSON also asserted by `@arkade-os/derivatives-sdk`.
func TestGoldenNativeTaprootParity(t *testing.T) {
	opPriv := privKeyFromByte(0x01)
	writerPriv := privKeyFromByte(0x02)
	holderPriv := privKeyFromByte(0x03)
	oracleAPriv := privKeyFromByte(0x04)
	oracleBPriv := privKeyFromByte(0x05)
	oracleCPriv := privKeyFromByte(0x06)
	backupAPriv := privKeyFromByte(0x07)
	backupBPriv := privKeyFromByte(0x08)
	publisherPriv := privKeyFromByte(0x09)
	payoutPriv := privKeyFromByte(0x0a)
	keeperAPriv := privKeyFromByte(0x0b)
	keeperBPriv := privKeyFromByte(0x0c)

	cfg := operatorConfig{
		operatorKey:       opPriv.PubKey(),
		operatorExitDelay: testOperatorExitDelay,
	}

	writerOutKey := xOnlyPub(writerPriv)
	holderOutKey := xOnlyPub(holderPriv)
	payoutOutKey := xOnlyPub(payoutPriv)

	const (
		expiry   int64 = 1_806_048_000
		deadline int64 = 1_750_000_600
	)

	// 1. OptionVault (kind 7 capped call 1x)
	vaultArt := loadArtifact(t, "option_vault.artifact.json")
	optionVault := compileArtifact(t, vaultArt, map[string][]byte{
		"kind":                 int64Bytes(7),
		"writerPk":             xOnlyPub(writerPriv),
		"holderPk":             xOnlyPub(holderPriv),
		"writerScript.program": writerOutKey,
		"writerScript.version": int64Bytes(1),
		"holderScript.program": holderOutKey,
		"holderScript.version": int64Bytes(1),
		"strike":               int64Bytes(2_400_000),
		"limit":                int64Bytes(8_000_000),
		"collateral":           int64Bytes(5_000_000),
		"premium":              int64Bytes(3_000_000),
		"expiry":               int64Bytes(expiry),
		"oraclePk":             xOnlyPub(oracleAPriv),
		"oracleB":              xOnlyPub(oracleBPriv),
		"oracleC":              xOnlyPub(oracleCPriv),
		"backupPk":             xOnlyPub(backupAPriv),
		"voidAfter":            int64Bytes(7 * 86_400),
		"fallbackDelay":        int64Bytes(exitSequence(testFallbackDelay)),
		"finalExitDelay":       int64Bytes(exitSequence(testFinalExitDelay)),
	}, cfg)

	// 2. OptionIntent (side 1, fundingMode 1 collateral advance)
	intentArt := loadArtifact(t, "option_intent.artifact.json")
	optionIntent := compileArtifact(t, intentArt, map[string][]byte{
		"userPk":               xOnlyPub(holderPriv),
		"userScript.program":   holderOutKey,
		"userScript.version":   int64Bytes(1),
		"solverScript.program": writerOutKey,
		"solverScript.version": int64Bytes(1),
		"optionScript.program": optionVault.pkScript[2:],
		"optionScript.version": int64Bytes(1),
		"payoutScript.program": payoutOutKey,
		"payoutScript.version": int64Bytes(1),
		"side":                 int64Bytes(1),
		"fundingMode":          int64Bytes(1),
		"collateral":           int64Bytes(5_000_000),
		"premium":              int64Bytes(3_000_000),
		"payoutAmount":         int64Bytes(2_000_000),
		"deadline":             int64Bytes(deadline),
	}, cfg)

	// 3. SeriesGenesisVault
	genArt := loadArtifact(t, "series_genesis_vault.artifact.json")
	seriesGenesisVault := compileArtifact(t, genArt, map[string][]byte{
		"publisherPk": xOnlyPub(publisherPriv),
	}, cfg)

	// Deterministic genesis txid (display order: 000102...1f; internal chainhash bytes are reversed!)
	genDisplayHex := "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff"
	usdDisplayHex := "ffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211"
	ctrlAsset, err := asset.NewAssetId(genDisplayHex, 0)
	if err != nil {
		t.Fatalf("ctrlAsset: %v", err)
	}
	longAsset, err := asset.NewAssetId(genDisplayHex, 1)
	if err != nil {
		t.Fatalf("longAsset: %v", err)
	}
	shortAsset, err := asset.NewAssetId(genDisplayHex, 2)
	if err != nil {
		t.Fatalf("shortAsset: %v", err)
	}
	usdAsset, err := asset.NewAssetId(usdDisplayHex, 0)
	if err != nil {
		t.Fatalf("usdAsset: %v", err)
	}

	// 4. SeriesVault (kind 0 capped NCL)
	svArt := loadArtifact(t, "series_vault.artifact.json")
	seriesVault := compileArtifact(t, svArt, map[string][]byte{
		"kind":            int64Bytes(0),
		"strike1":         int64Bytes(2_400_000),
		"strike2":         int64Bytes(8_000_000),
		"expiry":          int64Bytes(expiry),
		"longAsset.txid":  longAsset.Txid[:],
		"longAsset.gidx":  int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid": shortAsset.Txid[:],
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

	// 5. SeriesMint
	smArt := loadArtifact(t, "series_mint.artifact.json")
	seriesMint := compileArtifact(t, smArt, map[string][]byte{
		"controlAsset.txid":   ctrlAsset.Txid[:],
		"controlAsset.gidx":   int64Bytes(int64(ctrlAsset.Index)),
		"longAsset.txid":      longAsset.Txid[:],
		"longAsset.gidx":      int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":     shortAsset.Txid[:],
		"shortAsset.gidx":     int64Bytes(int64(shortAsset.Index)),
		"vaultScript.program": seriesVault.pkScript[2:],
		"vaultScript.version": int64Bytes(1),
		"expiry":              int64Bytes(expiry),
		"backupPkA":           xOnlyPub(backupAPriv),
		"backupPkB":           xOnlyPub(backupBPriv),
		"keeperPkA":           xOnlyPub(keeperAPriv),
		"keeperPkB":           xOnlyPub(keeperBPriv),
		"emergencyDelay":      int64Bytes(exitSequence(testEmergencyDelay)),
	}, cfg)

	// 6. SeriesOpenIntent (Rail B USD payout)
	soArt := loadArtifact(t, "series_open_intent.artifact.json")
	seriesOpenIntent := compileArtifact(t, soArt, map[string][]byte{
		"userPk":               xOnlyPub(holderPriv),
		"userScript.program":   holderOutKey,
		"userScript.version":   int64Bytes(1),
		"mintScript.program":   seriesMint.pkScript[2:],
		"mintScript.version":   int64Bytes(1),
		"vaultScript.program":  seriesVault.pkScript[2:],
		"vaultScript.version":  int64Bytes(1),
		"payoutScript.program": payoutOutKey,
		"payoutScript.version": int64Bytes(1),
		"longAsset.txid":       longAsset.Txid[:],
		"longAsset.gidx":       int64Bytes(int64(longAsset.Index)),
		"shortAsset.txid":      shortAsset.Txid[:],
		"shortAsset.gidx":      int64Bytes(int64(shortAsset.Index)),
		"collateral":           int64Bytes(4_400_000),
		"payoutAmount":         int64Bytes(0),
		"payoutAsset.txid":     usdAsset.Txid[:],
		"payoutAsset.gidx":     int64Bytes(int64(usdAsset.Index)),
		"payoutAssetAmount":    int64Bytes(1_000_000_000),
		"deadline":             int64Bytes(deadline),
	}, cfg)

	// 7. SeriesExitIntent
	seArt := loadArtifact(t, "series_exit_intent.artifact.json")
	seriesExitIntent := compileArtifact(t, seArt, map[string][]byte{
		"userPk":             xOnlyPub(holderPriv),
		"userScript.program": holderOutKey,
		"userScript.version": int64Bytes(1),
		"minBtcOut":          int64Bytes(4_400_000),
		"deadline":           int64Bytes(deadline),
	}, cfg)

	// 8. OrderIntent (generic partial-fill Bitcoin -> USD order primitive)
	dummyAsset, err := asset.NewAssetId("0000000000000000000000000000000000000000000000000000000000000001", 0)
	if err != nil {
		t.Fatalf("dummyAsset: %v", err)
	}
	oiArt := loadArtifact(t, "order_intent.artifact.json")
	orderIntent := compileArtifact(t, oiArt, map[string][]byte{
		"userPk":             xOnlyPub(holderPriv),
		"userScript.program": holderOutKey,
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

	got := goldenVectorFile{
		OptionVault:        hex.EncodeToString(optionVault.pkScript),
		OptionIntent:       hex.EncodeToString(optionIntent.pkScript),
		SeriesGenesisVault: hex.EncodeToString(seriesGenesisVault.pkScript),
		SeriesVault:        hex.EncodeToString(seriesVault.pkScript),
		SeriesMint:         hex.EncodeToString(seriesMint.pkScript),
		SeriesOpenIntent:   hex.EncodeToString(seriesOpenIntent.pkScript),
		SeriesExitIntent:   hex.EncodeToString(seriesExitIntent.pkScript),
		OrderIntent:        hex.EncodeToString(orderIntent.pkScript),
	}

	goldenPath := filepath.Join("golden_native_pkscripts.json")
	if os.Getenv("UPDATE_GOLDEN") == "1" {
		raw, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatalf("marshal golden: %v", err)
		}
		if err := os.WriteFile(goldenPath, append(raw, '\n'), 0o644); err != nil {
			t.Fatalf("write golden: %v", err)
		}
	}

	raw, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Fatalf("read golden %s: %v", goldenPath, err)
	}
	var want goldenVectorFile
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatalf("parse golden: %v", err)
	}
	if got != want {
		t.Fatalf("Go native Taproot pkScript mismatch:\n got: %+v\nwant: %+v", got, want)
	}
}
