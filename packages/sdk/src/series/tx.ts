import {
  DUST_SATS,
  Q_MAX,
  seriesLongPayoff,
  seriesShortPayoff,
} from "@arkade-os/derivatives-pricing";
import {
  asset,
  Extension,
  type CSVMultisigTapscript,
  type ExtensionPacket,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";

import type { OptionFixingInput } from "../bilateral/tx.js";
import {
  CARRIER_SATS,
  DEFAULT_MIN_COIN_RUNWAY_S,
  GENESIS_CONTROL_GIDX,
} from "../constants.js";
import { centsOf, diaKeyIndex } from "../dia.js";
import {
  buildCovenantTx,
  type AssetCoin,
  type BuiltOffchainTx,
  type Coin,
  type SignedSpend,
} from "../native.js";
import { calcArkadeTapSighash } from "../sighash.js";
import type {
  BoundSeries,
  BoundSeriesExitIntent,
  BoundSeriesGenesisVault,
  BoundSeriesOpenIntent,
} from "./contracts.js";

const { AssetGroup, AssetId, AssetInput, AssetOutput, AssetRef, Packet } = asset;

export type SeriesDiaFixingBase = Omit<OptionFixingInput, "oracleSig">;

export type SeriesOracleQuorumSig = {
  /** Oracle index: `0` = `oraclePk`, `1` = `oracleB`, `2` = `oracleC`. */
  idx: 0 | 1 | 2;
  /** 64-byte BIP-340 Schnorr signature over `btcUsdFixDigest({ expiry, cents, time })`. */
  sig: Uint8Array;
};

function resolveDiaKey(fixing: SeriesDiaFixingBase): bigint {
  if (fixing.diaKey !== undefined) return fixing.diaKey;
  const idx = diaKeyIndex({
    price: fixing.price,
    time: Number(fixing.time),
    nonce: fixing.nonce,
    intentExpiry: Number(fixing.intentExpiry),
    sig: fixing.sig,
  });
  return idx >= 0 ? BigInt(idx) : 0n;
}

/**
 * Guard against spending mint lanes or funding coins that are too close to VTXO batch expiry.
 * Refuses coins without a valid `expiresAt` or with less than `minRunwaySec` remaining.
 */
export function assertCoinRunway(
  label: string,
  expiresAtSec: number | undefined,
  nowSec: number,
  minRunwaySec: number = DEFAULT_MIN_COIN_RUNWAY_S,
): void {
  if (expiresAtSec === undefined || !Number.isFinite(expiresAtSec) || expiresAtSec <= 0) {
    throw new Error(`${label} missing valid VTXO expiresAt for runway check`);
  }
  const remaining = expiresAtSec - nowSec;
  if (remaining < minRunwaySec) {
    throw new Error(`${label} VTXO runway too short (${remaining}s < ${minRunwaySec}s); renew first`);
  }
}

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

export function buildSeriesGenesisVaultBind(input: {
  genesisVault: BoundSeriesGenesisVault;
  laneCoin: Coin;
  controlAssetId: string;
  mintPkScript: Uint8Array;
  mintProgramKey: Uint8Array;
  publisherSig: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  if (input.publisherSig.length !== 64) throw new Error("publisherSig must be 64 bytes");
  const packet = Packet.create([
    AssetGroup.create(
      AssetId.fromString(input.controlAssetId),
      null,
      [AssetInput.create(0, 1n)],
      [AssetOutput.create(0, 1n)],
      [],
    ),
  ]);
  return buildCovenantTx(
    [
      {
        script: input.genesisVault.script,
        fn: "bind",
        callArgs: {
          "mintScript.program": input.mintProgramKey,
          "mintScript.version": 1n,
          sig: input.publisherSig,
        },
        coin: input.laneCoin,
      },
    ],
    [{ script: input.mintPkScript, amount: BigInt(input.laneCoin.value) }],
    [packet],
    input.checkpoint,
  );
}

/** Compute the checkpoint-bound `ArkadeTapSighash` for `SeriesGenesisVault.bind` and sign with `publisherSigner`. */
export async function signSeriesGenesisBind(input: {
  genesisVault: BoundSeriesGenesisVault;
  laneCoin: Coin;
  controlAssetId: string;
  mintPkScript: Uint8Array;
  mintProgramKey: Uint8Array;
  publisherSigner: Uint8Array | ((digest: Uint8Array) => Promise<Uint8Array> | Uint8Array);
  checkpoint: CSVMultisigTapscript.Type;
}): Promise<{ built: BuiltOffchainTx; sighash: Uint8Array; signature: Uint8Array }> {
  const placeholderSig = new Uint8Array(64);
  const draft = buildSeriesGenesisVaultBind({
    genesisVault: input.genesisVault,
    laneCoin: input.laneCoin,
    controlAssetId: input.controlAssetId,
    mintPkScript: input.mintPkScript,
    mintProgramKey: input.mintProgramKey,
    publisherSig: placeholderSig,
    checkpoint: input.checkpoint,
  });
  const sighash = calcArkadeTapSighash({
    arkTx: draft.arkTx,
    checkpointTx: draft.checkpoints[0]!,
    inputIndex: 0,
  });
  const signature = typeof input.publisherSigner === "function"
    ? await input.publisherSigner(sighash)
    : schnorr.sign(sighash, input.publisherSigner);
  if (signature.length !== 64) {
    throw new Error(`publisher signature must be 64 bytes, got ${signature.length}`);
  }
  const built = buildSeriesGenesisVaultBind({
    genesisVault: input.genesisVault,
    laneCoin: input.laneCoin,
    controlAssetId: input.controlAssetId,
    mintPkScript: input.mintPkScript,
    mintProgramKey: input.mintProgramKey,
    publisherSig: signature,
    checkpoint: input.checkpoint,
  });
  return { built, sighash, signature };
}

/**
 * Build the atomic series-opening v3 Arkade transaction composing:
 *   - vin 0: `SeriesMint.mint()` (controlAsset carrier lane)
 *   - vin 1: `SeriesOpenIntent.finalize()` (borrower's collateral + >= 330-sat Long carrier)
 *   - vin 2+: winning MM's signed Bitcoin and/or Arkade USD inputs
 *
 * Notice: because `SeriesOpenIntent` enforces `locked >= collateral + DUST_SATS`, the borrower's
 * Long token output receives `locked - collateral` (>= 330 sats) directly from the borrower's own
 * funding coin, eliminating the 330-sat MM dust subsidy.
 */
export function buildSeriesAtomicOpen(input: {
  series: BoundSeries;
  controlAssetId: string;
  mintLaneCoin: AssetCoin;
  openIntent: BoundSeriesOpenIntent;
  intentCoin: AssetCoin;
  mmSpends: (SignedSpend & { expiresAt?: number })[];
  mmShortPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  mmPayoutAssetInputs?: { mmSpendIndex: number; amount: bigint }[];
  mmPayoutAssetChange?: { changeOutputIndex: number; amount: bigint };
  payoutCarrierSats?: bigint;
  shortCarrierSats?: bigint;
  nowSec?: number;
  minCoinRunwaySec?: number;
  skipRunwayCheck?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  if (!input.skipRunwayCheck) {
    const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
    const minRunway = input.minCoinRunwaySec ?? DEFAULT_MIN_COIN_RUNWAY_S;
    assertCoinRunway("mintLaneCoin", input.mintLaneCoin.expiresAt, nowSec, minRunway);
    assertCoinRunway("intentCoin", input.intentCoin.expiresAt, nowSec, minRunway);
    input.mmSpends.forEach((sp, i) => {
      assertCoinRunway(`mmSpends[${i}]`, sp.expiresAt, nowSec, minRunway);
    });
  }

  const collateral = input.openIntent.collateral;
  const locked = BigInt(input.intentCoin.value);
  const minRequired = collateral + CARRIER_SATS;
  if (locked < minRequired) {
    throw new Error(
      `intent coin underfunded: ${locked} < ${minRequired} (collateral ${collateral} + borrower carrier ${CARRIER_SATS})`,
    );
  }
  const userLongSats = locked - collateral;
  const shortCarrierSats = input.shortCarrierSats ?? CARRIER_SATS;
  if (shortCarrierSats < DUST_SATS) throw new Error("shortCarrierSats below dust");

  const payoutSats = input.openIntent.rail === "btc"
    ? input.openIntent.payoutAmount
    : (input.payoutCarrierSats ?? CARRIER_SATS);
  if (payoutSats < DUST_SATS) throw new Error("payoutSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.series.mintPkScript, amount: BigInt(input.mintLaneCoin.value) }, // vout 0: mint lane
    { script: input.series.vaultPkScript, amount: collateral }, // vout 1: SeriesVault
    { script: input.openIntent.payoutPkScript, amount: payoutSats }, // vout 2: payout (Bitcoin or Arkade USD)
    { script: input.openIntent.userPkScript, amount: userLongSats }, // vout 3: User Long tokens + carrier/change
    { script: input.mmShortPkScript, amount: shortCarrierSats }, // vout 4: MM Short tokens
    ...(input.mmChangeOutputs ?? []),
  ];

  const totalIn = BigInt(input.mintLaneCoin.value)
    + locked
    + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced atomic open Bitcoin: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const groups: asset.AssetGroup[] = [
    AssetGroup.create(
      AssetId.fromString(input.controlAssetId),
      null,
      [AssetInput.create(0, 1n)],
      [AssetOutput.create(0, 1n)],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.longAssetId),
      null,
      [],
      [AssetOutput.create(3, collateral)],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.shortAssetId),
      null,
      [],
      [AssetOutput.create(4, collateral)],
      [],
    ),
  ];

  if (input.openIntent.rail === "asset") {
    const assetIns = input.mmPayoutAssetInputs ?? [];
    if (assetIns.length === 0) throw new Error("Rail B atomic open requires mmPayoutAssetInputs");
    const payoutOuts: asset.AssetOutput[] = [AssetOutput.create(2, input.openIntent.payoutAssetAmount)];
    if (input.mmPayoutAssetChange && input.mmPayoutAssetChange.amount > 0n) {
      payoutOuts.push(
        AssetOutput.create(5 + input.mmPayoutAssetChange.changeOutputIndex, input.mmPayoutAssetChange.amount),
      );
    }
    groups.push(
      AssetGroup.create(
        AssetId.fromString(input.openIntent.payoutAssetId),
        null,
        assetIns.map((x) => AssetInput.create(2 + x.mmSpendIndex, x.amount)),
        payoutOuts,
        [],
      ),
    );
  }

  return buildCovenantTx(
    [
      { script: input.series.mintScript, fn: "mint", coin: input.mintLaneCoin },
      { script: input.openIntent.script, fn: "finalize", coin: input.intentCoin },
      ...input.mmSpends,
    ],
    outputs,
    [Packet.create(groups)],
    input.checkpoint,
  );
}

/** Build `SeriesOpenIntent.cancel` or `cancelCltv` (`cancelAuto`) refunding full sats + any assets to `userPkScript`. */
export function buildSeriesOpenCancel(input: {
  openIntent: Pick<BoundSeriesOpenIntent, "script" | "userPkScript">;
  intentCoin: AssetCoin;
  auto?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  const packets: ExtensionPacket[] = [];
  if (input.intentCoin.assets && input.intentCoin.assets.length > 0) {
    packets.push(
      Packet.create(
        input.intentCoin.assets.map((a) =>
          AssetGroup.create(
            AssetId.fromString(a.assetId),
            null,
            [AssetInput.create(0, a.amount)],
            [AssetOutput.create(0, a.amount)],
            [],
          ),
        ),
      ),
    );
  }
  return buildCovenantTx(
    [{ script: input.openIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    [{ script: input.openIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    packets,
    input.checkpoint,
  );
}

/** Build permissionless `SeriesVault.burn()` burning equal Long + Short pairs to release pure Bitcoin. */
export function buildSeriesVaultBurn(input: {
  series: BoundSeries;
  vaultCoin: Coin;
  tokenSpends: SignedSpend[];
  longInputs: { tokenSpendIndex: number; amount: bigint }[];
  shortInputs: { tokenSpendIndex: number; amount: bigint }[];
  passthroughAssets?: { tokenSpendIndex: number; assetId: string; amount: bigint }[];
  burnQty: bigint;
  recipientPkScript: Uint8Array;
  tokenChangePkScript?: Uint8Array;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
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

  const groups: asset.AssetGroup[] = [
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.longAssetId),
      null,
      input.longInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      longChange > 0n ? [AssetOutput.create(tokenChangeVout, longChange)] : [],
      [],
    ),
    AssetGroup.create(
      AssetId.fromString(input.series.assetIds.shortAssetId),
      null,
      input.shortInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      shortChange > 0n ? [AssetOutput.create(tokenChangeVout, shortChange)] : [],
      [],
    ),
    ...[...passthroughByAsset.entries()].map(([assetId, ins]) => {
      const total = ins.reduce((s, x) => s + x.amount, 0n);
      return AssetGroup.create(
        AssetId.fromString(assetId),
        null,
        ins.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
        [AssetOutput.create(tokenChangeVout, total)],
        [],
      );
    }),
  ];

  return buildCovenantTx(
    [{ script: input.series.vaultScript, fn: "burn", coin: input.vaultCoin }, ...input.tokenSpends],
    outputs,
    [Packet.create(groups)],
    input.checkpoint,
  );
}

/**
 * Build post-expiry `SeriesVault.redeemLong` / `redeemShort` authorized by a pinned DIA print
 * and any 2-of-3 canonical oracle quorum signatures (`{0, 1, 2}`). Works for BOTH `kind = 0` and `kind = 1`.
 */
export function buildSeriesVaultRedeem(input: {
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
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  if (input.fixing.sig.length !== 64) throw new Error("dia signature must be 64 bytes");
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
  const packet = Packet.create([
    AssetGroup.create(
      AssetId.fromString(assetIdStr),
      null,
      input.tokenInputs.map((x) => AssetInput.create(1 + x.tokenSpendIndex, x.amount)),
      tokenChange > 0n ? [AssetOutput.create(tokenChangeVout, tokenChange)] : [],
      [],
    ),
  ]);

  const diaKey = resolveDiaKey(input.fixing);
  const fn = input.side === "long" ? "redeemLong" : "redeemShort";
  return buildCovenantTx(
    [
      {
        script: input.series.vaultScript,
        fn,
        callArgs: {
          price: input.fixing.price,
          time: input.fixing.time,
          nonce: input.fixing.nonce,
          intentExpiry: input.fixing.intentExpiry,
          diaKey,
          sig: input.fixing.sig,
          idx1: BigInt(first.idx),
          sig1: first.sig,
          idx2: BigInt(second.idx),
          sig2: second.sig,
        },
        coin: input.vaultCoin,
      },
      ...input.tokenSpends,
    ],
    outputs,
    [packet],
    input.checkpoint,
  );
}

/** Build permissionless pure-Bitcoin 2-to-1 `SeriesVault.merge()`. */
export function buildSeriesVaultMerge(input: {
  series: BoundSeries;
  coinA: Coin;
  coinB: Coin;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  const total = BigInt(input.coinA.value) + BigInt(input.coinB.value);
  return buildCovenantTx(
    [
      { script: input.series.vaultScript, fn: "merge", coin: input.coinA },
      { script: input.series.vaultScript, fn: "merge", coin: input.coinB },
    ],
    [{ script: input.series.vaultPkScript, amount: total }],
    [],
    input.checkpoint,
  );
}

/**
 * Compute the mandatory dust top-up (in satoshis) required by `SeriesVault.enforceVaultRemainder`
 * when spending a vault VTXO of value `lockedSats` for `payoutSats`.
 *
 * Returns `0n` when the vault coin is drained cleanly (`rem == 0`) or leaves `>= 330` sats,
 * and `330n - rem` (`1..329` sats) when a sub-dust remainder must be topped up to preserve
 * pooled solvency for other token holders. Wallets can prefer vault coins where this returns `0n`.
 */
export function seriesVaultRemainderTopUpSats(lockedSats: bigint, payoutSats: bigint): bigint {
  if (lockedSats < payoutSats) {
    throw new Error(`vault coin (${lockedSats}) underfunded for payout (${payoutSats})`);
  }
  const rem = lockedSats - payoutSats;
  return rem > 0n && rem < DUST_SATS ? DUST_SATS - rem : 0n;
}

/**
 * Build atomic early exit `SeriesExitIntent.finalize()` supporting cashless settle and USD early repayment.
 * Always returns 100% of `intentCoin.value` (`btcOutSats + lockedSats`) to `userPkScript`.
 *
 * Integration safety (A15): `SeriesExitIntent` is asset-agnostic and forwards ALL assets sitting on
 * `intentCoin` to `mmTokenPkScript`. Wallets MUST fund `SeriesExitIntent` from a dedicated VTXO
 * carrying only the exact exit tokens, and market makers SHOULD pass `expectedAssets` so fills fail
 * closed if `intentCoin.assets` diverges in asset IDs or quantities.
 */
export function buildSeriesExitFill(input: {
  exitIntent: BoundSeriesExitIntent;
  intentCoin: AssetCoin;
  mmSpends: SignedSpend[];
  btcOutSats?: bigint;
  mmTokenPkScript: Uint8Array;
  mmChangeOutputs?: { script: Uint8Array; amount: bigint }[];
  mmTokenCarrierSats?: bigint;
  /** Optional strict 1-to-1 check of exact asset IDs and amounts required on `intentCoin`. */
  expectedAssets?: readonly { assetId: string; amount: bigint }[];
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  const assets = input.intentCoin.assets ?? [];
  if (assets.length === 0) {
    throw new Error("SeriesExitIntent fill requires intentCoin to carry Long (and optional USD) tokens");
  }
  if (input.expectedAssets !== undefined) {
    const actualByAsset = new Map<string, bigint>();
    for (const a of assets) {
      const id = a.assetId.toLowerCase();
      actualByAsset.set(id, (actualByAsset.get(id) ?? 0n) + a.amount);
    }
    const wantByAsset = new Map<string, bigint>();
    for (const e of input.expectedAssets) {
      if (e.amount <= 0n) throw new Error(`expectedAssets amount must be positive for ${e.assetId}`);
      const id = e.assetId.toLowerCase();
      wantByAsset.set(id, (wantByAsset.get(id) ?? 0n) + e.amount);
    }
    if (actualByAsset.size !== wantByAsset.size) {
      throw new Error(
        `SeriesExitIntent asset count mismatch: intentCoin carries ${actualByAsset.size} distinct asset(s), expected ${wantByAsset.size}`,
      );
    }
    for (const [id, wantAmt] of wantByAsset) {
      const gotAmt = actualByAsset.get(id);
      if (gotAmt !== wantAmt) {
        throw new Error(
          `SeriesExitIntent asset mismatch for ${id}: intentCoin carries ${gotAmt ?? 0n}, expected ${wantAmt}`,
        );
      }
    }
  }
  const btcOutSats = input.btcOutSats ?? input.exitIntent.minBtcOut;
  if (btcOutSats < input.exitIntent.minBtcOut) {
    throw new Error(`btcOutSats (${btcOutSats}) below minBtcOut (${input.exitIntent.minBtcOut})`);
  }
  const lockedSats = BigInt(input.intentCoin.value);
  const mmTokenCarrierSats = input.mmTokenCarrierSats ?? CARRIER_SATS;
  if (mmTokenCarrierSats < DUST_SATS) throw new Error("mmTokenCarrierSats below dust");

  const outputs: { script: Uint8Array; amount: bigint }[] = [
    { script: input.exitIntent.userPkScript, amount: btcOutSats + lockedSats },
    { script: input.mmTokenPkScript, amount: mmTokenCarrierSats },
    ...(input.mmChangeOutputs ?? []),
  ];
  const totalIn = lockedSats + input.mmSpends.reduce((s, sp) => s + BigInt(sp.coin.value), 0n);
  const totalOut = outputs.reduce((s, o) => s + o.amount, 0n);
  if (totalIn !== totalOut) {
    throw new Error(`unbalanced exit fill Bitcoin: inputs=${totalIn} != outputs=${totalOut}`);
  }

  const packet = Packet.create(
    assets.map((a) =>
      AssetGroup.create(
        AssetId.fromString(a.assetId),
        null,
        [AssetInput.create(0, a.amount)],
        [AssetOutput.create(1, a.amount)],
        [],
      ),
    ),
  );

  return buildCovenantTx(
    [{ script: input.exitIntent.script, fn: "finalize", coin: input.intentCoin }, ...input.mmSpends],
    outputs,
    [packet],
    input.checkpoint,
  );
}

/** Build `SeriesExitIntent.cancel` or `cancelCltv` (`cancelAuto`) tunneling 100% of sats + tokens back to `userPkScript`. */
export function buildSeriesExitCancel(input: {
  exitIntent: Pick<BoundSeriesExitIntent, "script" | "userPkScript">;
  intentCoin: AssetCoin;
  auto?: boolean;
  checkpoint: CSVMultisigTapscript.Type;
}): BuiltOffchainTx {
  const assets = input.intentCoin.assets ?? [];
  const packets: ExtensionPacket[] = assets.length > 0
    ? [
        Packet.create(
          assets.map((a) =>
            AssetGroup.create(
              AssetId.fromString(a.assetId),
              null,
              [AssetInput.create(0, a.amount)],
              [AssetOutput.create(0, a.amount)],
              [],
            ),
          ),
        ),
      ]
    : [];
  return buildCovenantTx(
    [{ script: input.exitIntent.script, fn: input.auto ? "cancelCltv" : "cancel", coin: input.intentCoin }],
    [{ script: input.exitIntent.userPkScript, amount: BigInt(input.intentCoin.value) }],
    packets,
    input.checkpoint,
  );
}

/**
 * Retire zero-payout or unwanted series Long/Short tokens off-vault in a plain Arkade asset burn
 * transaction without touching `SeriesVault` (audit L2 companion helper). Reclaims 100% of the
 * token carrier satoshis back to `recipientPkScript`.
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

  return buildCovenantTx(
    [...input.tokenSpends],
    [{ script: input.recipientPkScript, amount: totalSats }],
    [Packet.create(groups)],
    input.checkpoint,
  );
}
