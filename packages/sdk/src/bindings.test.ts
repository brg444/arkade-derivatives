import assert from "node:assert/strict";
import { test } from "vitest";

import { DefaultVtxo } from "@arkade-os/sdk";

import { bindBilateralOption, bindSeries, planOptionFill, TESTNET_UNUSED_ORACLE_B_PUBKEY, xOnly } from "./index.js";
import {
  OP_KEY,
  WRITER_KEY,
  HOLDER_KEY,
  ORACLE_A_KEY,
  ORACLE_B_KEY,
  ORACLE_C_KEY,
  BACKUP_A_KEY,
  BACKUP_B_KEY,
  KEEPER_A_KEY,
  KEEPER_B_KEY,
  GENESIS_TXID,
  EXPIRY,
  DEADLINE,
  dummyPrevTx,
  testCheckpoint,
} from "./test-fixtures.js";

test("series and bilateral bindings reject placeholder keys and invalid delays", () => {
  // xOnly validates secp256k1 curve membership (rejecting zero, >= p, and off-curve keys)
  assert.throws(() => xOnly(new Uint8Array(32)), /invalid secp256k1 pubkey/);
  assert.throws(() => xOnly(new Uint8Array(32).fill(0xff)), /invalid secp256k1 pubkey/);
  assert.throws(() => xOnly(new Uint8Array(32).fill(0x11)), /invalid secp256k1 pubkey/);

  // NUMS nit: bindSeries refuses unspendable NUMS oracle placeholder keys
  assert.throws(
    () =>
      bindSeries({
        operatorKey: OP_KEY,
        kind: 0,
        strike1: 2_400_000n,
        strike2: 0n,
        expiry: EXPIRY,
        genesisTxid: GENESIS_TXID,
        oraclePk: ORACLE_A_KEY,
        oracleBPk: Uint8Array.from(Buffer.from(TESTNET_UNUSED_ORACLE_B_PUBKEY, "hex")),
        oracleCPk: ORACLE_C_KEY,
        backupPkA: BACKUP_A_KEY,
        backupPkB: BACKUP_B_KEY,
        keeperPkA: KEEPER_A_KEY,
        keeperPkB: KEEPER_B_KEY,
      }),
    /NUMS placeholder/,
  );

  // bindBilateralOption enforces fallbackDelay > finalExitDelay and distinct backupPk
  assert.throws(
    () =>
      bindBilateralOption({
        operatorKey: OP_KEY,
        side: 1,
        kind: 0,
        strike: 5_000_000n,
        limit: 0n,
        collateral: 5_000_000n,
        premium: 500_000n,
        expiry: EXPIRY,
        deadline: DEADLINE,
        writerPk: WRITER_KEY,
        holderPk: HOLDER_KEY,
        oraclePk: ORACLE_A_KEY,
        oracleBPk: ORACLE_B_KEY,
        oracleCPk: ORACLE_C_KEY,
        backupPk: BACKUP_A_KEY,
        fallbackDelay: 22_016n,
        finalExitDelay: 108_032n,
      }),
    /must exceed finalExitDelay/,
  );
});

test("bilateral expiry follows the fixing grid and fill change clears dust", () => {
  const cp = testCheckpoint();
  // A01: bindBilateralOption rejects off-grid expiries (matching DiaCsfs.verifyFixing) and accepts aligned expiries
  const baseBilateral = {
    operatorKey: OP_KEY,
    side: 1 as const,
    kind: 0 as const,
    strike: 5_000_000n,
    limit: 0n,
    collateral: 5_000_000n,
    premium: 500_000n,
    deadline: DEADLINE,
    writerPk: WRITER_KEY,
    holderPk: HOLDER_KEY,
    oraclePk: ORACLE_A_KEY,
    oracleBPk: ORACLE_B_KEY,
    oracleCPk: ORACLE_C_KEY,
    backupPk: BACKUP_A_KEY,
  };
  assert.throws(() => bindBilateralOption({ ...baseBilateral, expiry: 1_796_310_901n }), /300s grid/);
  assert.throws(() => bindBilateralOption({ ...baseBilateral, expiry: 1800n }), /300s grid/);
  const alignedOpt = bindBilateralOption({ ...baseBilateral, expiry: 1_796_310_900n });
  assert.equal(alignedOpt.vaultArgs.expiry, 1_796_310_900n);

  // planOptionFill rejects side-1 sub-dust change (1..330 sats) even when solverChangeOutputs balances total sats
  const mmDefault = new DefaultVtxo.Script({
    pubKey: WRITER_KEY,
    serverPubKey: OP_KEY,
    csvTimelock: { type: "seconds", value: 2048n },
  });
  assert.throws(
    () =>
      planOptionFill({
        option: alignedOpt,
        intentCoin: {
          txid: "a1".repeat(32),
          vout: 0,
          value: 500_200n, // +200 sat sub-dust overpay over 500,000 premium
          prevTx: dummyPrevTx(alignedOpt.intentPkScript, 500_200n),
        },
        solverSpends: [
          {
            coin: {
              txid: "a2".repeat(32),
              vout: 0,
              value: 5_000_000n,
              prevTx: dummyPrevTx(mmDefault.pkScript, 5_000_000n),
            },
            tapLeafScript: mmDefault.forfeit(),
            tapTree: mmDefault.encode(),
          },
        ],
        solverChangeOutputs: [{ script: mmDefault.pkScript, amount: 200n }], // would otherwise balance totalIn == totalOut!
      }),
    /sub-dust user change/,
  );
});
