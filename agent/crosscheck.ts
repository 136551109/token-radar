// Token Launch Radar — Uniswap cross-check (ETHGlobal Agentic Markets, Day 2).
//
// Day 1's agent prices the watchlist as if no token existed yet. Some
// watchlist protocols have since launched (or always had) a token, and
// for those the model's implied value can be checked against a real
// market: the deepest Uniswap pool for the token. This module does
// that check and nothing else — it never feeds back into the model's
// price or the watch / farm / skip gates in agent/decide.ts.
//
// Token identity is never guessed from a ticker search. A watchlist
// protocol is treated as tokenised only when one of these holds:
//   1. DefiLlama's own protocol entry carries a gecko_id (DefiLlama
//      itself asserts the token), or
//   2. the protocol is a CDP (a stablecoin issuer, whose token is its
//      product) AND CoinGecko has a coin whose id equals the
//      protocol's DefiLlama slug, whose name matches the protocol
//      name exactly, and which actually trades at ~$1. DefiLlama does
//      not attach stablecoins to CDP entries, so this is the one case
//      where the token has to be resolved from CoinGecko's side.
// Anything weaker would manufacture a cross-check out of someone
// else's token: the watchlist contains an "Ember" protocol and
// CoinGecko's same-named "ember" coin is an unrelated agency token,
// and the same trap exists for vault shares and memecoins. Tier-2
// candidates that fail any later step (no EVM contract, no Uniswap
// pair, lookup error) are skipped silently — an unverified identity
// earns no record at all, not even a "no pool" one.
//
// Price and basis:
//   pool price — deepest-liquidity Uniswap pair (DexScreener) for the
//                token's contract on an EVM chain where Uniswap is
//                deployed. Non-Uniswap pairs never set the price.
//   supply     — circulating supply from CoinGecko, the same basis as
//                the market caps the peer multiples are built from;
//                total supply only if circulating is not reported,
//                and the record says which basis it used.
//   deviation  — (pool price x supply - model implied) / model
//                implied, in percent. |deviation| > 30% is flagged
//                into the decision log. The threshold is fixed (set
//                2026-12-03); it is a flag, not a gate: decisions do
//                not change because of it.
//
// Failure policy mirrors the fees fetch in run.ts: a source failing
// for one protocol marks that protocol's record "error" (or leaves
// it unchecked) and the run continues. Numbers are never invented —
// a record exists only when a real pool price was read.
//
// Sources (all public, no key):
//   https://api.coingecko.com/api/v3/coins/list        id -> name map
//   https://api.coingecko.com/api/v3/coins/{id}        platforms, supply
//   https://api.dexscreener.com/latest/dex/tokens/{address}   pairs

import type { SnapshotProtocol } from '../lib/model.ts';

/** Fixed flag threshold, set 2026-12-03. Do not tune per protocol. */
export const CROSS_CHECK_THRESHOLD_PCT = 30;

export interface CrossCheckRecord {
  status: 'ok' | 'no_uniswap_pool' | 'error';
  token_symbol: string;
  token_address: string | null;
  /** DexScreener chain id of the pool used, e.g. 'ethereum', 'base'. */
  chain: string | null;
  pair_address: string | null;
  pool_price_usd: number | null;
  pool_liquidity_usd: number | null;
  supply_basis: 'circulating' | 'total' | null;
  supply: number | null;
  pool_implied_mcap_usd: number | null;
  /** Model implied value restated per token, on the same supply basis. */
  implied_price_usd: number | null;
  deviation_pct: number | null;
  flagged: boolean;
  note: string | null;
  error: string | null;
}

export interface CrossCheckMeta {
  /** Protocols with a completed (status ok) cross-check. */
  checked: number;
  /** Completed cross-checks flagged beyond the threshold. */
  flagged: number;
  /** Tokenised protocols with no readable Uniswap pool. */
  no_pool: number;
  /** Whether the CoinGecko id list loaded (tier-2 resolution needs it). */
  tier2_enabled: boolean;
}

const COINGECKO = 'https://api.coingecko.com/api/v3';
const DEXSCREENER = 'https://api.dexscreener.com/latest/dex/tokens';
const FETCH_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 120_000;
const RETRIES = 2;
const COINGECKO_SPACING_MS = 3_000;

/** CoinGecko platform id -> DexScreener chain id, for chains where
 *  Uniswap is deployed and DexScreener indexes its pairs. A platform
 *  not in this map cannot produce a Uniswap price here. */
const EVM_PLATFORMS: Record<string, string> = {
  ethereum: 'ethereum',
  base: 'base',
  'arbitrum-one': 'arbitrum',
  'optimistic-ethereum': 'optimism',
  'polygon-pos': 'polygon',
  'binance-smart-chain': 'bsc',
  avalanche: 'avalanche',
  monad: 'monad',
  unichain: 'unichain',
  linea: 'linea',
  scroll: 'scroll',
  zksync: 'zksync',
  sonic: 'sonic',
  berachain: 'berachain',
  mantle: 'mantle',
  blast: 'blast',
  celo: 'celo',
};

async function fetchJson(url: string, label: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= RETRIES + 1; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
      return (await res.json()) as unknown;
    } catch (err) {
      lastErr = err;
      if (attempt <= RETRIES) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normaliseName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

interface CoinDetail {
  symbol: string;
  platforms: Record<string, string>;
  circulating: number | null;
  total: number | null;
  priceUsd: number | null;
}

async function fetchCoinDetail(id: string): Promise<CoinDetail | null> {
  const url = `${COINGECKO}/coins/${encodeURIComponent(id)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`;
  let raw: unknown = null;
  // The free CoinGecko tier rate-limits hard from some IPs; a 429 gets
  // a long backoff rather than fetchJson's short retries.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      raw = await fetchJson(url, `coingecko coin ${id}`);
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('HTTP 429') && attempt < 2) {
        await sleep(20_000);
        continue;
      }
      return null;
    }
  }
  if (raw === null) return null;
  const d = raw as {
    symbol?: string;
    platforms?: Record<string, string>;
    market_data?: {
      circulating_supply?: number | null;
      total_supply?: number | null;
      current_price?: { usd?: number | null };
    };
  };
  if (typeof d.symbol !== 'string') return null;
  const num = (v: number | null | undefined): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  return {
    symbol: d.symbol.toUpperCase(),
    platforms: d.platforms ?? {},
    circulating: num(d.market_data?.circulating_supply),
    total: num(d.market_data?.total_supply),
    priceUsd: num(d.market_data?.current_price?.usd),
  };
}

interface DexPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  priceUsd?: string;
  liquidity?: { usd?: number };
  baseToken?: { address?: string };
}

/** Deepest Uniswap pair for one token contract on its expected chain. */
async function deepestUniswapPair(
  address: string,
  dexChain: string,
): Promise<{ pair: string; price: number; liquidity: number } | null> {
  const raw = (await fetchJson(`${DEXSCREENER}/${address}`, `dexscreener ${address}`)) as { pairs?: DexPair[] };
  let best: { pair: string; price: number; liquidity: number } | null = null;
  for (const p of raw.pairs ?? []) {
    if (p.dexId !== 'uniswap' || p.chainId !== dexChain) continue;
    if ((p.baseToken?.address ?? '').toLowerCase() !== address.toLowerCase()) continue;
    const price = typeof p.priceUsd === 'string' ? Number(p.priceUsd) : NaN;
    if (!Number.isFinite(price) || price <= 0) continue;
    const liquidity = typeof p.liquidity?.usd === 'number' && Number.isFinite(p.liquidity.usd) ? p.liquidity.usd : 0;
    if (best === null || liquidity > best.liquidity) {
      best = { pair: p.pairAddress ?? '', price, liquidity };
    }
  }
  return best;
}

function baseRecord(symbol: string): CrossCheckRecord {
  return {
    status: 'error',
    token_symbol: symbol,
    token_address: null,
    chain: null,
    pair_address: null,
    pool_price_usd: null,
    pool_liquidity_usd: null,
    supply_basis: null,
    supply: null,
    pool_implied_mcap_usd: null,
    implied_price_usd: null,
    deviation_pct: null,
    flagged: false,
    note: null,
    error: null,
  };
}

async function checkOne(
  p: SnapshotProtocol,
  impliedValue: number,
  coinList: Map<string, string> | null,
): Promise<CrossCheckRecord | null> {
  // Tier 1: DefiLlama's own entry asserts the token via gecko_id.
  // Tier 2: a CDP (stablecoin issuer) whose slug is a CoinGecko coin
  // id with an exactly matching name; the ~$1 price is verified after
  // the detail fetch below. `asserted` tracks whether the token's
  // identity is established independently of this module's lookups —
  // only asserted tokens earn non-ok records (no pool / error);
  // a tier-2 candidate that fails any step stays silent.
  let coinId: string | null = null;
  let asserted = false;
  if (p.gecko_id !== null && p.gecko_id !== '') {
    coinId = p.gecko_id;
    asserted = true;
  } else if (coinList !== null && p.category === 'CDP') {
    const listed = coinList.get(p.slug);
    if (listed !== undefined && normaliseName(listed) === normaliseName(p.name)) {
      coinId = p.slug;
    }
  }
  if (coinId === null) return null;

  const detail = await fetchCoinDetail(coinId);
  if (detail === null) {
    if (!asserted) return null;
    const rec = baseRecord(p.symbol ?? coinId.toUpperCase());
    rec.error = `CoinGecko coin lookup failed for ${coinId}; no price read this run.`;
    return rec;
  }
  if (!asserted) {
    // Tier-2 corroboration: the coin must actually be the stablecoin
    // it claims to be — trading at ~$1 on CoinGecko's aggregate.
    if (detail.priceUsd === null || detail.priceUsd < 0.98 || detail.priceUsd > 1.02) return null;
    asserted = true;
  }

  // EVM contracts for this token on chains where Uniswap is deployed.
  const addresses: { address: string; dexChain: string }[] = [];
  for (const [platform, address] of Object.entries(detail.platforms)) {
    const dexChain = EVM_PLATFORMS[platform];
    if (dexChain === undefined) continue;
    if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)) continue;
    addresses.push({ address, dexChain });
  }
  if (addresses.length === 0) {
    const rec = baseRecord(detail.symbol);
    rec.status = 'no_uniswap_pool';
    rec.note = 'Token identity is established but CoinGecko lists no EVM contract for it, so no Uniswap pool can be read.';
    return rec;
  }

  const supply = detail.circulating ?? detail.total;
  const supplyBasis: 'circulating' | 'total' | null =
    detail.circulating !== null ? 'circulating' : detail.total !== null ? 'total' : null;
  if (supply === null || supplyBasis === null) {
    const rec = baseRecord(detail.symbol);
    rec.error = `CoinGecko reports no supply for ${coinId}; a pool price alone cannot be compared with a valuation.`;
    return rec;
  }

  let best: { pair: string; price: number; liquidity: number; address: string; dexChain: string } | null = null;
  let lastErr: unknown = null;
  for (const { address, dexChain } of addresses) {
    try {
      const found = await deepestUniswapPair(address, dexChain);
      if (found !== null && (best === null || found.liquidity > best.liquidity)) {
        best = { ...found, address, dexChain };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (best === null) {
    const rec = baseRecord(detail.symbol);
    if (lastErr !== null) {
      rec.error = `DexScreener lookup failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`;
    } else {
      rec.status = 'no_uniswap_pool';
      rec.note = 'Token has EVM contracts but no Uniswap pair was found for any of them.';
    }
    return rec;
  }

  const poolImpliedMcap = best.price * supply;
  const deviationPct = ((poolImpliedMcap - impliedValue) / impliedValue) * 100;
  const notes: string[] = [];
  if (p.category === 'CDP' && best.price >= 0.97 && best.price <= 1.03) {
    notes.push('Stablecoin: the market cap here is supply outstanding, not an equity-style valuation of the issuer — the model prices the issuer, the pool prices the coin, so this comparison is mechanical.');
  }
  if (best.liquidity < 1_000) {
    notes.push(`Deepest Uniswap pool holds only $${Math.round(best.liquidity)} of liquidity — the price is real but fragile, so read the deviation as indicative, not precise.`);
  }
  return {
    status: 'ok',
    token_symbol: detail.symbol,
    token_address: best.address,
    chain: best.dexChain,
    pair_address: best.pair,
    pool_price_usd: best.price,
    pool_liquidity_usd: best.liquidity,
    supply_basis: supplyBasis,
    supply,
    pool_implied_mcap_usd: Math.round(poolImpliedMcap),
    implied_price_usd: impliedValue / supply,
    deviation_pct: Number(deviationPct.toFixed(1)),
    flagged: Math.abs(deviationPct) > CROSS_CHECK_THRESHOLD_PCT,
    note: notes.length > 0 ? notes.join(' ') : null,
    error: null,
  };
}

/**
 * Cross-check every watchlist protocol that has a resolvable token.
 * Returns one record per protocol where a token was established
 * (status ok / no_uniswap_pool / error); protocols with no token
 * resolution are absent from the map, never given an invented record.
 */
export async function crossCheckWatchlist(
  protocols: SnapshotProtocol[],
  impliedBySlug: Map<string, number>,
): Promise<{ records: Map<string, CrossCheckRecord>; meta: CrossCheckMeta }> {
  let coinList: Map<string, string> | null = null;
  try {
    const raw = (await fetchJson(`${COINGECKO}/coins/list`, 'coingecko coins/list', LIST_TIMEOUT_MS)) as {
      id?: string;
      name?: string;
    }[];
    coinList = new Map();
    for (const c of raw) {
      if (typeof c.id === 'string' && typeof c.name === 'string') coinList.set(c.id, c.name);
    }
  } catch (err) {
    process.stderr.write(
      `agent: coingecko coins/list failed, tier-2 token resolution disabled this run: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const records = new Map<string, CrossCheckRecord>();
  let detailCalls = 0;
  for (const p of protocols) {
    const implied = impliedBySlug.get(p.slug);
    if (implied === undefined || implied <= 0) continue;
    // Spacing keeps the free CoinGecko tier happy; only protocols that
    // resolve to a coin id actually spend a detail call (inside checkOne
    // via fetchCoinDetail), so space calls by tracking resolutions here.
    const willResolve =
      (p.gecko_id !== null && p.gecko_id !== '') ||
      (coinList !== null && p.category === 'CDP' && coinList.get(p.slug) !== undefined &&
        normaliseName(coinList.get(p.slug)!) === normaliseName(p.name));
    if (willResolve && detailCalls > 0) await sleep(COINGECKO_SPACING_MS);
    let rec: CrossCheckRecord | null = null;
    try {
      rec = await checkOne(p, implied, coinList);
    } catch (err) {
      rec = baseRecord(p.symbol ?? p.slug.toUpperCase());
      rec.error = `cross-check failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (willResolve) detailCalls += 1;
    if (rec !== null) records.set(p.slug, rec);
  }

  const all = [...records.values()];
  const meta: CrossCheckMeta = {
    checked: all.filter((r) => r.status === 'ok').length,
    flagged: all.filter((r) => r.status === 'ok' && r.flagged).length,
    no_pool: all.filter((r) => r.status === 'no_uniswap_pool').length,
    tier2_enabled: coinList !== null,
  };
  return { records, meta };
}
