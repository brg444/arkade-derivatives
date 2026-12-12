import assert from "node:assert/strict";
import test from "node:test";

import { schnorr } from "@noble/curves/secp256k1.js";

import {
  bytesToHex,
  canonicalizeQuorum2of3,
  decodePositionState,
  encodePositionState,
  freshMarkDigest,
  fundingIndexDigest,
  marketId,
  POSITION_MODE_LINEAR_LONG,
  positionStateExtensionPacket,
  signPositionState,
  STATE_PACKET_BYTES,
  STATE_PACKET_TYPE,
  symbolHash,
  verifyPositionStateSigs,
  verifyQuorum2of3,
} from "./index.js";
import {
  privFromByte,
  p2trFromKey,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
} from "./test-fixtures.js";

test("OracleStream verifies quorum digests and StatePacket binds bilateral signatures", () => {
  // 1. OracleStream: BTC/USD symbolHash matches Go DIA Keccak-256 constant + 2-of-3 quorum verification
  const btcSym = symbolHash("BTC/USD");
  assert.equal(bytesToHex(btcSym), "ee62665949c883f9e0f6f002eac32e00bd59dfe6c34e92a91c37d6a8322d6489");
  const mkt = marketId("BTC-USD-PERP");
  assert.equal(mkt.length, 32);

  const markDigest = freshMarkDigest({ symbolHash: btcSym, cents: 5_295_025n, time: 1_750_000_100n });
  const markSigA = schnorr.sign(markDigest, privFromByte(0x04));
  const markSigC = schnorr.sign(markDigest, privFromByte(0x06));
  const oracles = [ORACLE_A_KEY, ORACLE_B_KEY, ORACLE_C_KEY] as const;
  // Reversed order [2, 0] is rejected by strict VM-parity verifyQuorum2of3 and normalized by canonicalizeQuorum2of3 (P5)
  assert.equal(
    verifyQuorum2of3({
      digest: markDigest,
      oracles,
      quorum: [
        { idx: 2, sig: markSigC },
        { idx: 0, sig: markSigA },
      ],
    }),
    false,
  );
  const canonicalAC = canonicalizeQuorum2of3({
    digest: markDigest,
    oracles,
    quorum: [
      { idx: 2, sig: markSigC },
      { idx: 0, sig: markSigA },
    ],
  });
  assert.ok(canonicalAC !== null && canonicalAC[0].idx === 0 && canonicalAC[1].idx === 2);
  assert.equal(verifyQuorum2of3({ digest: markDigest, oracles, quorum: canonicalAC }), true);
  // Duplicate oracle index must fail quorum check
  assert.equal(
    verifyQuorum2of3({
      digest: markDigest,
      oracles,
      quorum: [
        { idx: 0, sig: markSigA },
        { idx: 0, sig: markSigA },
      ],
    }),
    false,
  );

  const fundDigest = fundingIndexDigest({
    marketId: mkt,
    epoch: 42n,
    markCents: 5_500_000n,
    cumFundingLong: 1_000_000_100_000n,
    cumFundingShort: 999_999_000_000n,
    time: 1_750_000_100n,
  });
  const fundSigB = schnorr.sign(fundDigest, privFromByte(0x05));
  const fundSigC = schnorr.sign(fundDigest, privFromByte(0x06));
  assert.equal(
    verifyQuorum2of3({
      digest: fundDigest,
      oracles,
      quorum: [
        { idx: 1, sig: fundSigB },
        { idx: 2, sig: fundSigC },
      ],
    }),
    true,
  );

  // 2. StatePacket: canonical 64-byte codec, vault-bound bilateral signing (M5), canonical rejection (L4), and packet(34)
  const vaultPkA = p2trFromKey(WRITER_KEY);
  const vaultPkB = p2trFromKey(HOLDER_KEY);
  const state = {
    mode: POSITION_MODE_LINEAR_LONG,
    seq: 7n,
    size: 100_000_000n,
    entryPrice: 5_000_000n,
    entryFunding: 1_000_000_000_000n,
    collateral: 10_000_000_000n,
    maintBps: 500n,
  };
  const blob = encodePositionState(state);
  assert.equal(blob.length, STATE_PACKET_BYTES);
  const decoded = decodePositionState(blob);
  assert.deepEqual(decoded, { version: 1n, ...state });

  // negative-zero (`0x80` sign byte) and flipped sign-bit collateral are rejected by decodePositionState
  const negZeroBlob = encodePositionState({ ...state, collateral: 0n });
  negZeroBlob[55] = 0x80;
  assert.throws(() => decodePositionState(negZeroBlob), /non-canonical/);
  const negCollatBlob = Uint8Array.from(blob);
  negCollatBlob[55] |= 0x80;
  assert.throws(() => decodePositionState(negCollatBlob), /non-negative|non-canonical/);

  const sigW = signPositionState(mkt, vaultPkA, blob, privFromByte(0x02));
  const sigH = signPositionState(mkt, vaultPkA, blob, privFromByte(0x03));
  assert.equal(
    verifyPositionStateSigs({
      marketId: mkt,
      vaultPkScript: vaultPkA,
      blob,
      minSeq: 7n,
      pkA: WRITER_KEY,
      sigA: sigW,
      pkB: HOLDER_KEY,
      sigB: sigH,
    }),
    true,
  );
  // cross-vault replay (different vaultPkScript) & stale minSeq (minSeq = 8) are rejected
  assert.equal(
    verifyPositionStateSigs({
      marketId: mkt,
      vaultPkScript: vaultPkB,
      blob,
      minSeq: 7n,
      pkA: WRITER_KEY,
      sigA: sigW,
      pkB: HOLDER_KEY,
      sigB: sigH,
    }),
    false,
  );
  assert.equal(
    verifyPositionStateSigs({
      marketId: mkt,
      vaultPkScript: vaultPkA,
      blob,
      minSeq: 8n,
      pkA: WRITER_KEY,
      sigA: sigW,
      pkB: HOLDER_KEY,
      sigB: sigH,
    }),
    false,
  );
  // Same pubkey on both sides must be rejected
  assert.equal(
    verifyPositionStateSigs({
      marketId: mkt,
      vaultPkScript: vaultPkA,
      blob,
      pkA: WRITER_KEY,
      sigA: sigW,
      pkB: WRITER_KEY,
      sigB: sigW,
    }),
    false,
  );

  const extPkt = positionStateExtensionPacket(state);
  assert.equal(extPkt.type(), STATE_PACKET_TYPE);
  assert.deepEqual(extPkt.serialize(), blob);
});

test("quorum signatures must follow ascending oracle indices", () => {
  // verifyQuorum2of3 enforces strict ascending VM order across all 6 permutations;
  //     canonicalizeQuorum2of3 normalizes any unordered valid pair into ascending VM order
  const oracles: [Uint8Array, Uint8Array, Uint8Array] = [ORACLE_A_KEY, ORACLE_B_KEY, ORACLE_C_KEY];
  const digest = freshMarkDigest({
    symbolHash: symbolHash("BTC/USD"),
    cents: 5_295_025n,
    time: 1_796_310_958n,
  });
  const sigs = [0x04, 0x05, 0x06].map((b) => schnorr.sign(digest, privFromByte(b)));
  for (const [a, b] of [
    [0, 1],
    [0, 2],
    [1, 2],
    [1, 0],
    [2, 0],
    [2, 1],
  ] as const) {
    const quorum = [
      { idx: a, sig: sigs[a]! },
      { idx: b, sig: sigs[b]! },
    ] as const;
    assert.equal(
      verifyQuorum2of3({ digest, oracles, quorum }),
      a < b,
      `ordering parity failed for [${a},${b}]`,
    );
    const canonical = canonicalizeQuorum2of3({ digest, oracles, quorum });
    assert.ok(canonical !== null && canonical[0].idx < canonical[1].idx);
    assert.equal(verifyQuorum2of3({ digest, oracles, quorum: canonical }), true);
  }
});
