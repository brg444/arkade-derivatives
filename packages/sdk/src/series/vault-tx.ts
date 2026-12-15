import {
  DUST_SATS,
  MIN_MINT_SATS,
  Q_MAX,
  seriesLongPayoff,
  seriesShortPayoff,
} from "@arkade-os/derivatives-pricing";
import {
  asset,
  Extension,
  type CSVMultisigTapscript,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import type { OptionFixingInput } from "../bilateral/tx.js";
import {
  CARRIER_SATS,
  DEFAULT_MIN_COIN_RUNWAY_S,
  GENESIS_CONTROL_GIDX,
} from "../constants.js";
import { centsOf, resolveDiaKey } from "../dia.js";
import { bytesToHex } from "../hex.js";
import { calcArkadeTapSighash } from "../sighash.js";
import {
  buildPlainAssetTx,
  buildPlannedCovenantTx,
  type AssetCoin,
  type AssetTransferPlan,
  type BuildCovenantTxOptions,
  type BuiltOffchainTx,
  type Coin,
  type CovenantTxPlan,
  type SignedSpend,
} from "../tx-builder.js";
import type {
  BoundSeries,
  BoundSeriesGenesisVault,
} from "./contracts.js";
import { assertCoinRunway } from "./intent-tx.js";

const { AssetGroup, AssetId, AssetInput, AssetOutput, AssetRef, Packet } = asset;

export type SeriesDiaFixingBase = Omit<OptionFixingInput, "oracleSig">;

export type SeriesOracleQuorumSig = {
  /** Oracle index: `0` = `oraclePk`, `1` = `oracleB`, `2` = `oracleC`. */
  idx: 0 | 1 | 2;
  /** 64-byte BIP-340 Schnorr signature over `btcUsdFixDigest({ expiry, cents, time })`. */
  sig: Uint8Array;
};

/**
 * Build the output list + 3-group asset packet for Series Genesis Tx 0:
 *   - Outputs `0..laneCount-1`: `laneSats` each to `SeriesGenesisVault`, holding 1 unit of `controlAsset`
 *   - Output `laneCount`: change to `publisherPkScript`, holding 1 dummy Long + 1 dummy Short
 *   - Output `laneCount + 1`: ARK Extension with the 3-group genesis `asset.Packet`
 */
export function buildSeriesGenesisOutputs(input: {
  genesisVaultPkScript: Uint8Array;
  publisherPkScript: Uint8Array;
  laneCount: number;
  laneSats?: bigint;
  totalInputSats: bigint;
}): { outputs: { script: Uint8Array; amount: bigint }[]; packet: asset.Packet } {
  if (!Number.isInteger(input.laneCount) || input.laneCount < 1 || input.laneCount > 64) {
    throw new Error(`laneCount must be an integer in [1, 64], got ${input.laneCount}`);
  }
  const laneSats = input.laneSats ?? CARRIER_SATS;
  if (laneSats < DUST_SATS) throw new Error(`laneSats must be >= ${DUST_SATS}`);
  const changeSats = input.totalInputSats - laneSats * BigInt(input.laneCount);
  if (changeSats < DUST_SATS) {
    throw new Error(`insufficient totalInputSats (${input.totalInputSats}) for ${input.laneCount} lanes + change`);
  }

  const changeVout = input.laneCount;
  const packet = Packet.create([
    AssetGroup.create(
      null,
      null,
      [],
      Array.from({ length: input.laneCount }, (_, vout) => AssetOutput.create(vout, 1n)),
      [],
    ),
    AssetGroup.create(null, AssetRef.fromGroupIndex(GENESIS_CONTROL_GIDX), [], [AssetOutput.create(changeVout, 1n)], []),
    AssetGroup.create(null, AssetRef.fromGroupIndex(GENESIS_CONTROL_GIDX), [], [AssetOutput.create(changeVout, 1n)], []),
  ]);
  const outputs = [
    ...Array.from({ length: input.laneCount }, () => ({ script: input.genesisVaultPkScript, amount: laneSats })),
    { script: input.publisherPkScript, amount: changeSats },
    Extension.create([packet]).txOut(),
  ];
  return { outputs, packet };
}

/** Plan one-time `SeriesGenesisVault.bind()` migrating a control-asset lane to `SeriesMint`. */
export function planSeriesGenesisVaultBind(input: {
  genesisVault: BoundSeriesGenesisVault;
  laneCoin: Coin;
  controlAssetId: string;
  mintPkScript: Uint8Array;
  mintProgramKey: Uint8Array;
  publisherSig: Uint8Array;
}): CovenantTxPlan {
  if (input.publisherSig.length !== 64) throw new Error("publisherSig must be 64 bytes");
  return {
    spends: [
      {
        script: input.genesisVault.script,
        fn: "bind",
        callArgs: {
          arkadeScript: [
            { program: input.mintProgramKey, version: 1n },
            input.publisherSig,
          ],
        },
        coin: input.laneCoin,
      },
    ],
    outputs: [{ script: input.mintPkScript, amount: BigInt(input.laneCoin.value) }],
    assets: [
      {
        assetId: input.controlAssetId,
        inputs: [{ vin: 0, amount: 1n }],
        outputs: [{ vout: 0, amount: 1n }],
      },
    ],
  };
}

/** Compute the checkpoint-bound `ArkadeTapSighash` for `SeriesGenesisVault.bind` and sign with `publisherSigner`. */
export async function signSeriesGenesisBind(
  input: {
    genesisVault: BoundSeriesGenesisVault;
    laneCoin: Coin;
    controlAssetId: string;
    mintPkScript: Uint8Array;
    mintProgramKey: Uint8Array;
    publisherSigner: Uint8Array | ((digest: Uint8Array) => Promise<Uint8Array> | Uint8Array);
  } & BuildCovenantTxOptions,
): Promise<{ built: BuiltOffchainTx; sighash: Uint8Array; signature: Uint8Array }> {
  const placeholderSig = new Uint8Array(64);
  const draft = await buildPlannedCovenantTx(
    planSeriesGenesisVaultBind({
      genesisVault: input.genesisVault,
      laneCoin: input.laneCoin,
      controlAssetId: input.controlAssetId,
      mintPkScript: input.mintPkScript,
      mintProgramKey: input.mintProgramKey,
      publisherSig: placeholderSig,
    }),
    input,
  );
  const sighash = calcArkadeTapSighash({
    arkTx: draft.arkTx,
    checkpointTx: draft.checkpoints[0]!,
    inputIndex: 0,
  });
  const signature = typeof input.publisherSigner === "function"
    ? await input.publisherSigner(sighash)
    : schnorr.sign(sighash, input.publisherSigner);
  if (signature.length !== 64) throw new Error(`publisher signature must be 64 bytes, got ${signature.length}`);
  const built = await buildPlannedCovenantTx(
    planSeriesGenesisVaultBind({
      genesisVault: input.genesisVault,
      laneCoin: input.laneCoin,
      controlAssetId: input.controlAssetId,
      mintPkScript: input.mintPkScript,
      mintProgramKey: input.mintProgramKey,
      publisherSig: signature,
    }),
    input,
  );
  return { built, sighash, signature };
}

/**
 * Plan standalone permissionless `SeriesMint.mint()` (vin 0 = `SeriesMint` lane coin, vin 1+ = pure-Bitcoin
 * funding coins) locking exact `mintQty` pure Bitcoin into `SeriesVault` (vout 1) and minting 1:1 `longAsset`
 * (vout 2) and `shortAsset` (vout 3) onto separate carrier outputs.
 * Enforces mandatory VTXO runway checks unless `skipRunwayCheck: true` (for offline unit tests only).
 */
export function planSeriesMint(input: {
  series: BoundSeries;
  mintLaneCoin: AssetCoin;
  fundingSpends: (Omit<SignedSpend, "coin"> & { coin: AssetCoin; expiresAt?: number })[];
  mintQty: bigint;
  longPkScript: Uint8Array;
  shortPkScript: Uint8Array;
  longCarrierSats?: bigint;
  shortCarrierSats?: bigint;
  changeOutputs?: { script: Uint8Array; amount: bigint }[];
  nowSec?: number;
  minCoinRunwaySec?: number;
  skipRunwayCheck?: boolean;
}): CovenantTxPlan {
  if (input.mintQty < MIN_MINT_SATS || input.mintQty > Q_MAX) {
    throw new Error(`mintQty out of range [${MIN_MINT_SATS}, ${Q_MAX}]: ${input.mintQty}`);
  }
  if (input.fundingSpends.length === 0) {
    throw new Error("planSeriesMint requires at least one fundingSpend");
  }
  const controlAssetId = input.series.assetIds.controlAssetId;
  const laneSats = BigInt(input.mintLaneCoin.value);
  if (laneSats < DUST_SATS) {
    throw new Error(`mintLaneCoin value below dust: ${laneSats}`);
  }
  if (input.mintLaneCoin.assets !== undefined) {
    const [ctrl] = input.mintLaneCoin.assets;
    if (
      input.mintLaneCoin.assets.length !== 1
      || !ctrl
      || ctrl.assetId.toLowerCase() !== controlAssetId.toLowerCase()
      || ctrl.amount !== 1n
    ) {
      throw new Error(`mintLaneCoin must carry exact 1 unit of controlAsset ${controlAssetId}`);
    }
  }
  input.fundingSpends.forEach((sp, i) => {
    if (sp.coin.assets && sp.coin.assets.length > 0) {
      throw new Error(`fundingSpends[${i}] must not carry Arkade assets`);
    }
  });
  if (!input.skipRunwayCheck) {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const minRunway = input.minCoinRunwaySec ?? DEFAULT_MIN_COIN_RUNWAY_S;
    assertCoinRunway("mintLaneCoin", input.mintLaneCoin.expiresAt, nowSec, minRunway);
    input.fundingSpends.forEach((sp, i) => {
      assertCoinRunway(`fundingSpends[${i}]`, sp.expiresAt ?? sp.coin.expiresAt, nowSec, minRunway);
    });
  }

  const vaultHex = bytesToHex(input.series.vaultPkScript);
  const mintHex = bytesToHex(input.series.mintPkScript);
  const longHex = bytesToHex(input.longPkScript);
  const shortHex = bytesToHex(input.shortPkScript);
  if (longHex === vaultHex || longHex === mintHex) {
    throw new Error("longPkScript must not alias series vaultPkScript or mintPkScript");
  }
  if (shortHex === vaultHex || shortHex === mintHex) {
    throw new Error("shortPkScript must not alias series vaultPkScript or mintPkScript");
  }
  const changeOutputs = input.changeOutputs ?? [];
  for (const [i, out] of changeOutputs.entries()) {
    if (out.amount < DUST_SATS) {
      throw new Error(`changeOutputs[${i}] amount below dust: ${out.amount}`);
    }
    const outHex = bytesToHex(out.script);
    if (outHex === vaultHex || outHex === mintHex) {
      throw new Error(`changeOutputs[${i}] script must not alias series vaultPkScript or mintPkScript`);
    }
  }

  const longCarrierSats = input.longCarrierSats ?? CARRIER_SATS;
  const shortCarrierSats = input.shortCarrierSats ?? CARRIER_SATS;
  if (longCarrierSats < DUST_SATS) throw new Error("longCarrierSats below dust");
  if (shortCarrierSats < DUST_SATS) throw new Error("shortCarrierSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.series.mintPkScript, amount: laneSats },
    { script: input.series.vaultPkScript, amount: input.mintQty },
    { script: input.longPkScript, amount: longCarrierSats },
    { script: input.shortPkScript, amount: shortCarrierSats },
    ...changeOutputs,
  ];

  const totalIn = laneSats + input.fundingSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced SeriesMint Bitcoin: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const assets: AssetTransferPlan[] = [
    {
      assetId: controlAssetId,
      inputs: [{ vin: 0, amount: 1n }],
      outputs: [{ vout: 0, amount: 1n }],
    },
    {
      assetId: input.series.assetIds.longAssetId,
      inputs: [],
      outputs: [{ vout: 2, amount: input.mintQty }],
    },
    {
      assetId: input.series.assetIds.shortAssetId,
      inputs: [],
      outputs: [{ vout: 3, amount: input.mintQty }],
    },
  ];

  return {
    spends: [{ script: input.series.mintScript, fn: "mint", coin: input.mintLaneCoin }],
    funding: input.fundingSpends,
    outputs,
    assets,
  };
}

/** Plan permissionless `SeriesVault.burn()` burning equal Long + Short pairs to release pure Bitcoin. */
export function planSeriesVaultBurn(input: {
  series: BoundSeries;
  vaultCoin: Coin;
  tokenSpends: SignedSpend[];
  longInputs: { tokenSpendIndex: number; amount: bigint }[];
  shortInputs: { tokenSpendIndex: number; amount: bigint }[];
  passthroughAssets?: { tokenSpendIndex: number; assetId: string; amount: bigint }[];
  burnQty: bigint;
  recipientPkScript: Uint8Array;
  tokenChangePkScript?: Uint8Array;
}): CovenantTxPlan {
  if (input.burnQty <= 0n || input.burnQty > Q_MAX) {
    throw new Error(`burnQty out of range: ${input.burnQty}`);
  }
  const locked = BigInt(input.vaultCoin.value);
  if (locked < input.burnQty) {
    throw new Error(`vault coin (${locked}) has less than burnQty (${input.burnQty})`);
  }
  const rem = locked - input.burnQty;
  const vaultOutSats = rem === 0n ? 0n : rem < DUST_SATS ? DUST_SATS : rem;
  const vaultTopUp = vaultOutSats - rem;

  const longInSum = input.longInputs.reduce((s, x) => s + x.amount, 0n);
  const shortInSum = input.shortInputs.reduce((s, x) => s + x.amount, 0n);
  if (longInSum < input.burnQty) throw new Error(`insufficient Long inputs (${longInSum} < ${input.burnQty})`);
  if (shortInSum < input.burnQty) throw new Error(`insufficient Short inputs (${shortInSum} < ${input.burnQty})`);
  const longChange = longInSum - input.burnQty;
  const shortChange = shortInSum - input.burnQty;

  const passthroughByAsset = new Map<string, { tokenSpendIndex: number; amount: bigint }[]>();
  for (const extra of input.passthroughAssets ?? []) {
    if (extra.amount <= 0n) continue;
    const id = extra.assetId.toLowerCase();
    if (id === input.series.assetIds.longAssetId || id === input.series.assetIds.shortAssetId) {
      throw new Error(`passthroughAssets must not include series Long/Short asset ${id}`);
    }
    const list = passthroughByAsset.get(id) ?? [];
    list.push({ tokenSpendIndex: extra.tokenSpendIndex, amount: extra.amount });
    passthroughByAsset.set(id, list);
  }

  const tokenSatsIn = input.tokenSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const hasTokenChange = longChange > 0n || shortChange > 0n || passthroughByAsset.size > 0;
  const tokenChangeSats = hasTokenChange ? CARRIER_SATS : 0n;
  const recipientSats = input.burnQty + tokenSatsIn - tokenChangeSats - vaultTopUp;
  if (recipientSats < DUST_SATS) {
    throw new Error(`recipient payout below dust (${recipientSats}); add carrier input or merge vault coins`);
  }

  const outputs: { script: Uint8Array; amount: bigint }[] = [];
  if (vaultOutSats > 0n) outputs.push({ script: input.series.vaultPkScript, amount: vaultOutSats });
  outputs.push({ script: input.recipientPkScript, amount: recipientSats });
  const tokenChangeVout = outputs.length;
  if (hasTokenChange) {
    outputs.push({ script: input.tokenChangePkScript ?? input.recipientPkScript, amount: tokenChangeSats });
  }

  const assets: AssetTransferPlan[] = [
    {
      assetId: input.series.assetIds.longAssetId,
      inputs: input.longInputs.map((x) => ({ vin: 1 + x.tokenSpendIndex, amount: x.amount })),
      outputs: longChange > 0n ? [{ vout: tokenChangeVout, amount: longChange }] : [],
    },
    {
      assetId: input.series.assetIds.shortAssetId,
      inputs: input.shortInputs.map((x) => ({ vin: 1 + x.tokenSpendIndex, amount: x.amount })),
      outputs: shortChange > 0n ? [{ vout: tokenChangeVout, amount: shortChange }] : [],
    },
    ...[...passthroughByAsset.entries()].map(([assetId, ins]) => {
      const total = ins.reduce((s, x) => s + x.amount, 0n);
      return {
        assetId,
        inputs: ins.map((x) => ({ vin: 1 + x.tokenSpendIndex, amount: x.amount })),
        outputs: [{ vout: tokenChangeVout, amount: total }],
      };
    }),
  ];

  return {
    spends: [{ script: input.series.vaultScript, fn: "burn", coin: input.vaultCoin }],
    funding: input.tokenSpends,
    outputs,
    assets,
  };
}

/**
 * Plan post-expiry `SeriesVault.redeemLong` / `redeemShort` authorized by a pinned DIA print
 * and any 2-of-3 canonical oracle quorum signatures (`{0, 1, 2}`). Works for BOTH `kind = 0` and `kind = 1`.
 */
export function planSeriesVaultRedeem(input: {
  series: BoundSeries;
  side: "long" | "short";
  vaultCoin: Coin;
  tokenSpends: SignedSpend[];
  tokenInputs: { tokenSpendIndex: number; amount: bigint }[];
  burnQty: bigint;
  fixing: SeriesDiaFixingBase;
  quorum: readonly [SeriesOracleQuorumSig, SeriesOracleQuorumSig];
  recipientPkScript: Uint8Array;
  tokenChangePkScript?: Uint8Array;
}): CovenantTxPlan {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature must be 64 bytes");
  const diaKey = resolveDiaKey(input.fixing);
  const [qA, qB] = input.quorum;
  if (qA.idx === qB.idx) throw new Error(`quorum requires two distinct oracle indices, got duplicate ${qA.idx}`);
  if (qA.sig.length !== 64 || qB.sig.length !== 64) throw new Error("quorum signatures must be 64 bytes");
  const [first, second] = qA.idx < qB.idx ? [qA, qB] : [qB, qA];

  const settlementPriceCents = centsOf(input.fixing.price);
  const payout = input.side === "long"
    ? seriesLongPayoff({
        kind: input.series.kind,
        price: settlementPriceCents,
        strike1: input.series.strike1,
        strike2: input.series.strike2,
        qty: input.burnQty,
      })
    : seriesShortPayoff({
        kind: input.series.kind,
        price: settlementPriceCents,
        strike1: input.series.strike1,
        strike2: input.series.strike2,
        qty: input.burnQty,
      });

  if (payout <= 0n) {
    throw new Error(`${input.side} payoff is 0 at settlement price ${settlementPriceCents}`);
  }
  const locked = BigInt(input.vaultCoin.value);
  if (locked < payout) {
    throw new Error(`vault coin (${locked}) underfunded for ${input.side} payout (${payout})`);
  }
  const rem = locked - payout;
  const vaultOutSats = rem === 0n ? 0n : rem < DUST_SATS ? DUST_SATS : rem;
  const vaultTopUp = vaultOutSats - rem;

  const tokenInSum = input.tokenInputs.reduce((s, x) => s + x.amount, 0n);
  if (tokenInSum < input.burnQty) throw new Error(`insufficient ${input.side} inputs (${tokenInSum} < ${input.burnQty})`);
  const tokenChange = tokenInSum - input.burnQty;
  const tokenSatsIn = input.tokenSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const tokenChangeSats = tokenChange > 0n ? CARRIER_SATS : 0n;
  const recipientSats = payout + tokenSatsIn - tokenChangeSats - vaultTopUp;
  if (recipientSats < DUST_SATS) {
    throw new Error(`recipient payout below dust (${recipientSats}); add carrier input or merge vault coins`);
  }

  const outputs: { script: Uint8Array; amount: bigint }[] = [];
  if (vaultOutSats > 0n) outputs.push({ script: input.series.vaultPkScript, amount: vaultOutSats });
  outputs.push({ script: input.recipientPkScript, amount: recipientSats });
  const tokenChangeVout = outputs.length;
  if (tokenChange > 0n) {
    outputs.push({ script: input.tokenChangePkScript ?? input.recipientPkScript, amount: tokenChangeSats });
  }

  const assetIdStr = input.side === "long"
    ? input.series.assetIds.longAssetId
    : input.series.assetIds.shortAssetId;
  const fn = input.side === "long" ? "redeemLong" : "redeemShort";

  return {
    spends: [
      {
        script: input.series.vaultScript,
        fn,
        callArgs: {
          arkadeScript: [
            input.fixing.price,
            input.fixing.time,
            input.fixing.nonce,
            input.fixing.intentExpiry,
            diaKey,
            input.fixing.sig,
            BigInt(first.idx),
            first.sig,
            BigInt(second.idx),
            second.sig,
          ],
        },
        coin: input.vaultCoin,
      },
    ],
    funding: input.tokenSpends,
    outputs,
    assets: [
      {
        assetId: assetIdStr,
        inputs: input.tokenInputs.map((x) => ({ vin: 1 + x.tokenSpendIndex, amount: x.amount })),
        outputs: tokenChange > 0n ? [{ vout: tokenChangeVout, amount: tokenChange }] : [],
      },
    ],
  };
}

/** Plan permissionless pure-Bitcoin 2-to-1 `SeriesVault.merge()`. */
export function planSeriesVaultMerge(input: {
  series: BoundSeries;
  coinA: Coin;
  coinB: Coin;
}): CovenantTxPlan {
  const total = BigInt(input.coinA.value) + BigInt(input.coinB.value);
  return {
    spends: [
      { script: input.series.vaultScript, fn: "merge", coin: input.coinA },
      { script: input.series.vaultScript, fn: "merge", coin: input.coinB },
    ],
    outputs: [{ script: input.series.vaultPkScript, amount: total }],
  };
}

/**
 * Compute the mandatory dust top-up (in satoshis) required by `SeriesVault.enforceVaultRemainder`
 * when spending a vault VTXO of value `lockedSats` for `payoutSats`.
 */
export function seriesVaultRemainderTopUpSats(lockedSats: bigint, payoutSats: bigint): bigint {
  if (lockedSats < payoutSats) {
    throw new Error(`vault coin (${lockedSats}) underfunded for payout (${payoutSats})`);
  }
  const rem = lockedSats - payoutSats;
  return rem > 0n && rem < DUST_SATS ? DUST_SATS - rem : 0n;
}

/**
 * Retire zero-payout or unwanted series Long/Short tokens off-vault in a plain Arkade asset burn
 * transaction without touching `SeriesVault`. Reclaims 100% of the token carrier satoshis back
 * to `recipientPkScript`.
 */
export function buildSeriesTokenBurn(input: {
  tokenSpends: SignedSpend[];
  burnAssets: { assetId: string; inputs: { tokenSpendIndex: number; amount: bigint }[] }[];
  recipientPkScript: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  if (input.tokenSpends.length === 0) throw new Error("buildSeriesTokenBurn requires at least one tokenSpend");
  if (input.burnAssets.length === 0) throw new Error("buildSeriesTokenBurn requires at least one burnAsset");
  const totalSats = input.tokenSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  if (totalSats < CARRIER_SATS) throw new Error(`carrier sats below dust: ${totalSats}`);

  const groups = input.burnAssets.map((b) => {
    if (b.inputs.length === 0) throw new Error(`burnAsset ${b.assetId} has no inputs`);
    return AssetGroup.create(
      AssetId.fromString(b.assetId),
      null,
      b.inputs.map((x) => AssetInput.create(x.tokenSpendIndex, x.amount)),
      [],
      [],
    );
  });

  return buildPlainAssetTx(
    [...input.tokenSpends],
    [{ script: input.recipientPkScript, amount: totalSats }],
    [Packet.create(groups)],
    input.checkpoint,
  );
}
