import {
  decodeIntent,
  DIA_PUBKEYS,
  DIA_REGISTRY,
  DIA_RPC,
  diaKeyIndex,
  ethAddressOf,
  intentByHashCall,
  intentRegisteredFilter,
  latestIntentCall,
  type DiaIntent,
} from "@arkade-os/derivatives-sdk";

async function diaRpc(
  method: string,
  params: unknown[],
  opts?: { rpcUrl?: string; signal?: AbortSignal; fetchFn?: typeof fetch },
): Promise<unknown> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const res = await fetchFn(opts?.rpcUrl ?? DIA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: opts?.signal,
  });
  if (!res.ok) throw new Error(`dia rpc HTTP ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? "dia rpc error");
  return body.result;
}

export async function fetchLatestDiaIntent(opts?: {
  rpcUrl?: string;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<DiaIntent> {
  const result = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: latestIntentCall() }, "latest"], opts);
  if (typeof result !== "string" || !result) throw new Error("dia latest intent empty");
  return decodeIntent(result);
}

/**
 * Fetch the newest BTC/USD `DiaIntent` signed by one of the pinned DIA Lasernet keys.
 * Falls back to scanning recent `IntentRegistered` logs if the registry head came from an unpinned signer.
 */
export async function fetchPinnedDiaIntent(opts?: {
  rpcUrl?: string;
  oraclePk?: Uint8Array;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}): Promise<DiaIntent> {
  const keys = opts?.oraclePk ? [opts.oraclePk] : DIA_PUBKEYS;
  const latest = await fetchLatestDiaIntent(opts);
  if (diaKeyIndex(latest, keys) >= 0) return latest;

  const head = Number(await diaRpc("eth_blockNumber", [], opts));
  const filter = intentRegisteredFilter();
  const logs = await diaRpc(
    "eth_getLogs",
    [
      {
        address: filter.address,
        fromBlock: `0x${Math.max(0, head - 20_000).toString(16)}`,
        toBlock: "latest",
        topics: filter.topics,
      },
    ],
    opts,
  );
  if (!Array.isArray(logs)) throw new Error("dia logs invalid");

  const want = new Set(keys.map(ethAddressOf));
  for (let i = logs.length - 1; i >= 0; i--) {
    const log = logs[i] as { data?: string; topics?: string[] };
    const data = (log.data ?? "").replace(/^0x/, "");
    const signer = data.slice(64 + 24, 128);
    if (!want.has(signer)) continue;
    const hash = log.topics?.[1];
    if (!hash) continue;
    const rawIntent = await diaRpc("eth_call", [{ to: DIA_REGISTRY, data: intentByHashCall(hash) }, "latest"], opts);
    if (typeof rawIntent !== "string") continue;
    const intent = decodeIntent(rawIntent);
    if (diaKeyIndex(intent, keys) >= 0) return intent;
  }
  throw new Error("no pinned DIA intent found");
}
