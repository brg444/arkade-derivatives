package contractstest

import (
	_ "embed"
	"encoding/json"
	"math/big"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/wire/v2"
)

//go:embed dia_samples.json
var observations []byte

type recordedDia struct {
	Expiry       int64
	RawPrice     string
	Cents        int64
	SampleTime   int64
	Nonce        string
	IntentExpiry int64
	DiaKey       int64
	SigHex       string
}

var recordedDiaPrimary, recordedDia1 = loadDiaSamples()

func loadDiaSamples() (recordedDia, recordedDia) {
	var samples []recordedDia
	if err := json.Unmarshal(observations, &samples); err != nil {
		panic(err)
	}
	if len(samples) != 2 || samples[0].DiaKey != 0 || samples[1].DiaKey != 1 {
		panic("expected both DIA keys")
	}
	return samples[0], samples[1]
}

// Change only the ECDSA S value so the negative fixture retains the same message and key.
func withHighS(wit wire.TxWitness, index int) wire.TxWitness {
	high := append(wire.TxWitness(nil), wit...)
	high[index] = append([]byte(nil), wit[index]...)
	scalar := new(big.Int).SetBytes(high[index][32:])
	scalar.Sub(btcec.S256().N, scalar).FillBytes(high[index][32:])
	return high
}
