package contractstest

import (
	"encoding/json"
	"github.com/btcsuite/btcd/wire/v2"
	"os"
	"testing"
)

func TestMathParity(t *testing.T) {
	op := privKeyFromByte(1).PubKey()
	var data map[string][][]string
	raw, e := os.ReadFile("math.json")
	if e != nil {
		t.Fatal(e)
	}
	if e = json.Unmarshal(raw, &data); e != nil {
		t.Fatal(e)
	}
	bound := compileArtifact(t, loadArtifact(t, "math.artifact.json"), map[string][]byte{"sentinel": int64Bytes(1)}, operatorConfig{op, testOperatorExitDelay})
	out := dummyOutPoint(1, 0)
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&out, nil, nil))
	tx.AddTxOut(wire.NewTxOut(50000, bound.pkScript))
	prevs := &mockPrevOuts{outputs: map[wire.OutPoint]*wire.TxOut{out: wire.NewTxOut(50000, bound.pkScript)}}
	for name, count := range map[string]int{"bilateral": 352, "pair": 176, "margin": 660} {
		t.Run(name, func(t *testing.T) {
			if len(data[name]) != count {
				t.Fatal("count")
			}
			for i, row := range data[name] {
				var w wire.TxWitness
				for j := len(row) - 1; j >= 0; j-- {
					s := row[j]
					w = append(w, scriptNumBytes(mustBigInt(s)))
				}
				if e := execArkadeLeaf(t, bound, name, name, op, tx, 0, prevs, w); e != nil {
					t.Fatal(i, row, e)
				}
				if i == 0 {
					w[0] = int64Bytes(3)
					if execArkadeLeaf(t, bound, name, name, op, tx, 0, prevs, w) == nil {
						t.Fatal("control")
					}
				}
			}
			t.Log("matches", count)
		})
	}
}
