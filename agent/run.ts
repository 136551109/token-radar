// Token Launch Radar — agent loop (ETHGlobal Agentic Markets, Day 1).
//
// Turns the one-shot snapshot model into a loop: fetch live DefiLlama
// data, re-price the watchlist with the unchanged v2 peer-multiple model
// in lib/model.ts, decide watch / farm / skip per protocol (see
// agent/decide.ts for the gates), and write the decision log to disk.
//
//   node agent/run.ts            # fetch, price, decide, write logs
//
// What it reads (all public, no key):
//   https://api.llama.fi/protocols
//     TVL, 7d change, market cap, category, chains, listing date —
//     mapped onto the same Snapshot shape main.ts reads from disk.
//     DefiLlama reports tokenless protocols with symbol "-" and no
//     gecko_id; those are normalised to null so the model's own
//     "records no token" test means the same thing it meant on the
//     sealed snapshot.
//   https://api.llama.fi/overview/fees
//     24h / 7d fees per protocol, attached as context only. If this
//     fetch fails the run continues with fees null and says so in the
//     log — a missing fee number is never invented.
//   CoinGecko + DexScreener (Day 2, see agent/crosscheck.ts)
//     For watchlist protocols that already have a token, the model's
//     implied value is cross-checked against the deepest Uniswap pool
//     price; deviations beyond ±30% are flagged in the log. The check
//     is read-only context: it never changes a decision.
//
// What it writes (all inside the repo):
//   decisions/latest.json        machine-readable run record
//   decisions/YYYY-MM-DD.md      human-readable decision log
//   dashboard/agent-data.js      window.AGENT_DECISIONS for agent.html
//
// Failure policy: if the protocols fetch fails, the run exits non-zero
// and writes nothing — a stale or invented board is worse than no run.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRadar, MODEL_VERSION, parseSnapshot, type Snapshot, type SnapshotProtocol } from '../lib/model.ts';
import { decide, type DecisionEntry } from './decide.ts';
import { crossCheckWatchlist, CROSS_CHECK_THRESHOLD_PCT, type CrossCheckMeta } from './crosscheck.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = join(here, '..');
const PROTOCOLS_URL = 'https://api.llama.fi/protocols';
const FEES_URL = 'https://api.llama.fi/overview/fees?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true';
const FETCH_TIMEOUT_MS = 120_000;
const RETRIES = 2;

function todayShanghai(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function money(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(0)}K`;
  return `$${Math.round(n)}`;
}

function pct(v: number | null): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
}

/** Pool prices are small; keep 4 significant figures so $0.01284 stays exact. */
function price(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'n/a';
  return `$${Number(v.toPrecision(4))}`;
}

async function fetchJson(url: string, label: string): Promise<unknown> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= RETRIES + 1; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`${label} fetch: HTTP ${res.status}`);
      return (await res.json()) as unknown;
    } catch (err) {
      lastErr = err;
      if (attempt <= RETRIES) {
        process.stderr.write(`agent: ${label} fetch attempt ${attempt} failed, retrying…\n`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastErr;
}

interface LlamaProtocol {
  slug?: string;
  name?: string;
  category?: string | null;
  chains?: string[];
  tvl?: number | null;
  change_7d?: number | null;
  mcap?: number | null;
  listedAt?: number | null;
  gecko_id?: string | null;
  symbol?: string | null;
}

function toSnapshotProtocol(p: LlamaProtocol): SnapshotProtocol | null {
  if (typeof p.slug !== 'string' || typeof p.name !== 'string') return null;
  const listedAt =
    typeof p.listedAt === 'number' && Number.isFinite(p.listedAt)
      ? new Date(p.listedAt * 1000).toISOString().slice(0, 10)
      : null;
  return {
    slug: p.slug,
    name: p.name,
    category: typeof p.category === 'string' ? p.category : null,
    chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
    tvl_usd: typeof p.tvl === 'number' && Number.isFinite(p.tvl) ? p.tvl : 0,
    change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
    mcap_usd: typeof p.mcap === 'number' && Number.isFinite(p.mcap) ? p.mcap : null,
    listed_at: listedAt,
    // DefiLlama marks tokenless protocols with symbol "-" and no gecko_id;
    // normalise both to null so recordsNoToken() reads them the same way
    // it read the sealed snapshot.
    gecko_id: typeof p.gecko_id === 'string' && p.gecko_id !== '' ? p.gecko_id : null,
    symbol:
      typeof p.symbol === 'string' && p.symbol !== '' && p.symbol !== '-' ? p.symbol : null,
  };
}

interface RunMeta {
  run_at: string;
  as_of: string;
  source: string;
  model_version: string;
  fetched: number;
  scanned: number;
  live_peer_count: number;
  watchlist_size: number;
  fees_coverage: number;
  fees_available: boolean;
  self_check: { sample: number; median_ape_pct: number; within_2x_pct: number; median_ratio: number };
  cross_check: CrossCheckMeta;
  counts: { farm: number; watch: number; skip: number };
}

interface RunRecord extends RunMeta {
  decisions: DecisionEntry[];
}

function renderMarkdown(record: RunRecord): string {
  const lines: string[] = [];
  const { run_at, as_of, source, model_version, scanned, live_peer_count, fees_coverage, fees_available, self_check, cross_check, counts } = record;
  lines.push(`# Agent decisions — ${as_of}`);
  lines.push('');
  lines.push(`Run at ${run_at} (Asia/Shanghai). Source: ${source}. Model: ${model_version} (unchanged).`);
  lines.push(`Fetched ${record.fetched} protocols from live DefiLlama data; kept ${scanned} at the snapshot's $5M TVL floor plus the full ${record.watchlist_size}-protocol watchlist; ${live_peer_count} traded protocols with mcap and TVL formed the peer set.`);
  lines.push(
    fees_available
      ? `Fees attached for ${fees_coverage} of ${record.watchlist_size} watchlist protocols; the rest are not reported by DefiLlama (shown as n/a, never invented).`
      : 'Fees fetch failed this run — all fee fields are n/a, decisions were made on TVL and implied value only.',
  );
  lines.push(`Self-check on the live peer set: median APE ${self_check.median_ape_pct}%, ${self_check.within_2x_pct}% within 2x, median estimate/actual ${self_check.median_ratio} (n=${self_check.sample}).`);
  lines.push(
    `Uniswap cross-check: ${cross_check.checked} watchlist token(s) priced against their deepest Uniswap pool, ${cross_check.flagged} flagged beyond ±${CROSS_CHECK_THRESHOLD_PCT}%, ${cross_check.no_pool} tokenised protocol(s) had no readable Uniswap pool` +
      (cross_check.tier2_enabled ? '.' : '; the CoinGecko id list failed this run, so only DefiLlama-asserted tokens were resolved.'),
  );
  lines.push('');
  lines.push(`Decisions: **${counts.farm} farm · ${counts.watch} watch · ${counts.skip} skip** out of ${record.watchlist_size}.`);
  lines.push('');
  const order = { farm: 0, watch: 1, skip: 2 } as const;
  const sorted = [...record.decisions].sort(
    (a, b) => order[a.decision] - order[b.decision] || b.implied_value_usd - a.implied_value_usd,
  );
  sorted.forEach((d, i) => {
    lines.push(`## ${i + 1}. ${d.name} (${d.slug}) — ${d.decision.toUpperCase()}`);
    lines.push('');
    lines.push(`- Implied value: ${money(d.implied_value_usd)} (range ${money(d.implied_low_usd)}–${money(d.implied_high_usd)}), peer ×${d.peer_multiple.toFixed(2)} from ${d.peer_sample} traded peers, confidence ${d.confidence}`);
    lines.push(`- TVL ${money(d.tvl_usd)}, 7d ${pct(d.change_7d)}, 24h fees ${d.fees_24h_usd === null ? 'n/a' : money(d.fees_24h_usd)}, 7d fees ${d.fees_7d_usd === null ? 'n/a' : money(d.fees_7d_usd)}`);
    if (d.prev_decision !== null) {
      const delta = d.implied_change_pct === null ? 'n/a' : `${d.implied_change_pct > 0 ? '+' : ''}${d.implied_change_pct}%`;
      lines.push(`- Previous run: ${d.prev_decision}, implied ${money(d.prev_implied_value_usd ?? 0)} (${delta} since)`);
    } else {
      lines.push('- Previous run: none (first agent run)');
    }
    lines.push(`- Reason: ${d.reason}`);
    const cc = d.cross_check;
    if (cc !== null && cc.status === 'ok') {
      lines.push(
        `- Uniswap cross-check: ${cc.token_symbol} pool price ${price(cc.pool_price_usd)} (Uniswap, ${cc.chain}, liquidity ${money(cc.pool_liquidity_usd ?? 0)}) x ${(cc.supply ?? 0).toLocaleString('en-US')} ${cc.supply_basis} supply = ${money(cc.pool_implied_mcap_usd ?? 0)} vs model implied ${money(d.implied_value_usd)} (implied price ${price(cc.implied_price_usd)}) — deviation ${pct(cc.deviation_pct)}${cc.flagged ? ` — FLAGGED beyond ±${CROSS_CHECK_THRESHOLD_PCT}%` : ''}`,
      );
      if (cc.note !== null) lines.push(`- Cross-check note: ${cc.note}`);
    }
    lines.push('');
  });

  const checked = record.decisions.filter((d) => d.cross_check !== null);
  if (checked.length > 0) {
    lines.push('## Uniswap cross-check — all records');
    lines.push('');
    lines.push(
      `Method: token identity from DefiLlama's gecko_id, or — for a CDP only — a CoinGecko coin whose id equals the protocol slug, whose name matches exactly, and which trades at ~$1 (a stablecoin issuer's own coin, which DefiLlama does not attach to CDP entries). Price from the deepest Uniswap pair (DexScreener) for the token's EVM contract; supply from CoinGecko on a circulating basis unless only total supply is reported. Deviation = (pool-implied market cap - model implied) / model implied. The ${CROSS_CHECK_THRESHOLD_PCT}% flag never changes a decision.`,
    );
    lines.push('');
    const oks = checked
      .filter((d) => d.cross_check!.status === 'ok')
      .sort((a, b) => Math.abs(b.cross_check!.deviation_pct ?? 0) - Math.abs(a.cross_check!.deviation_pct ?? 0));
    for (const d of oks) {
      const cc = d.cross_check!;
      lines.push(
        `- **${d.name} (${cc.token_symbol})** — pool ${price(cc.pool_price_usd)} on Uniswap/${cc.chain} (pair ${cc.pair_address}, liquidity ${money(cc.pool_liquidity_usd ?? 0)}); pool-implied ${money(cc.pool_implied_mcap_usd ?? 0)} vs model implied ${money(d.implied_value_usd)}; deviation ${pct(cc.deviation_pct)}${cc.flagged ? ' — FLAGGED' : ''}.${cc.note !== null ? ` ${cc.note}` : ''}`,
      );
    }
    for (const d of checked.filter((x) => x.cross_check!.status !== 'ok')) {
      const cc = d.cross_check!;
      lines.push(
        cc.status === 'no_uniswap_pool'
          ? `- **${d.name} (${cc.token_symbol})** — tokenised, but no readable Uniswap pool this run.${cc.note !== null ? ` ${cc.note}` : ''}`
          : `- **${d.name} (${cc.token_symbol})** — cross-check error: ${cc.error ?? 'unknown'}`,
      );
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const date = todayShanghai();
  const watchlist = JSON.parse(readFileSync(join(here, 'watchlist.json'), 'utf8')) as { slugs: string[] };
  if (!Array.isArray(watchlist.slugs) || watchlist.slugs.length === 0) {
    throw new Error('agent: watchlist.json has no slugs');
  }

  const rawProtocols = (await fetchJson(PROTOCOLS_URL, 'protocols')) as LlamaProtocol[];
  if (!Array.isArray(rawProtocols) || rawProtocols.length === 0) {
    throw new Error('agent: /protocols returned no protocols');
  }

  let feesBySlug = new Map<string, { fees24h: number | null; fees7d: number | null }>();
  let feesAvailable = true;
  try {
    const rawFees = (await fetchJson(FEES_URL, 'fees')) as { protocols?: { slug?: string; total24h?: number | null; total7d?: number | null }[] };
    for (const p of rawFees.protocols ?? []) {
      if (typeof p.slug !== 'string') continue;
      feesBySlug.set(p.slug, {
        fees24h: typeof p.total24h === 'number' && Number.isFinite(p.total24h) ? p.total24h : null,
        fees7d: typeof p.total7d === 'number' && Number.isFinite(p.total7d) ? p.total7d : null,
      });
    }
  } catch (err) {
    feesAvailable = false;
    process.stderr.write(`agent: fees fetch failed, continuing without fees: ${err instanceof Error ? err.message : String(err)}\n`);
  }

  const protocols: SnapshotProtocol[] = [];
  for (const p of rawProtocols) {
    const mapped = toSnapshotProtocol(p);
    if (mapped !== null) protocols.push(mapped);
  }
  // Mirror how the sealed snapshot was built: protocols at TVL >= $5M.
  // The watchlist is always kept in full, even when a watchlist
  // protocol falls below the floor or stops reporting TVL — it is a
  // decision subject, not a peer, and dropping it would silently fake
  // full coverage. Without the floor the peer set fills with 3,500+
  // zero-TVL and micro-TVL rows and the global median multiple jumps
  // from ~0.26 to ~1.56, far off the sealed snapshot's 0.21.
  const FLOOR_USD = 5_000_000;
  const fetched = protocols.length;
  const watchSet = new Set(watchlist.slugs);
  const inScope = protocols.filter((p) => p.tvl_usd >= FLOOR_USD || watchSet.has(p.slug));

  const snapshot: Snapshot = {
    as_of: date,
    source: 'DefiLlama api.llama.fi/protocols + /overview/fees (live)',
    floor_usd: FLOOR_USD,
    protocols: inScope,
    watchlist: watchlist.slugs,
  };
  // parseSnapshot round-trips the shape so a malformed live payload fails
  // here, before any decision is written.
  parseSnapshot(JSON.stringify(snapshot));

  const { data } = buildRadar(snapshot);
  const watchRows = data.rows.filter((r) => r.watchlist);
  const missing = watchlist.slugs.filter((s) => !watchRows.some((r) => r.slug === s));
  if (missing.length > 0) {
    throw new Error(`agent: watchlist slugs missing from priced board: ${missing.join(', ')}`);
  }

  const prevPath = join(repo, 'decisions', 'latest.json');
  const prevBySlug = new Map<string, { decision: 'farm' | 'watch' | 'skip'; implied_value_usd: number }>();
  if (existsSync(prevPath)) {
    try {
      const prev = JSON.parse(readFileSync(prevPath, 'utf8')) as RunRecord;
      for (const d of prev.decisions ?? []) {
        prevBySlug.set(d.slug, { decision: d.decision, implied_value_usd: d.implied_value_usd });
      }
    } catch {
      process.stderr.write('agent: previous decisions/latest.json unreadable, treating as first run\n');
    }
  }

  const decisions: DecisionEntry[] = watchRows.map((row) => {
    const fees = feesBySlug.get(row.slug) ?? { fees24h: null, fees7d: null };
    return decide(row, fees, prevBySlug.get(row.slug) ?? null);
  });
  decisions.sort((a, b) => b.implied_value_usd - a.implied_value_usd);

  // Day 2: Uniswap cross-check. Runs after pricing/deciding, fills in
  // each entry's cross_check, and appends the flag to the reason of
  // any entry whose pool-implied value deviates beyond the threshold.
  // A cross-check failure never fails the run (see crosscheck.ts).
  const watchProtocols = inScope.filter((p) => watchSet.has(p.slug));
  const impliedBySlug = new Map(decisions.map((d) => [d.slug, d.implied_value_usd]));
  const { records: crossRecords, meta: crossMeta } = await crossCheckWatchlist(watchProtocols, impliedBySlug);
  for (const d of decisions) {
    const cc = crossRecords.get(d.slug) ?? null;
    d.cross_check = cc;
    if (cc !== null && cc.status === 'ok' && cc.flagged) {
      d.reason +=
        ` Uniswap cross-check FLAG: the deepest Uniswap pool prices ${cc.token_symbol} at ${price(cc.pool_price_usd)}, ` +
        `implying ${money(cc.pool_implied_mcap_usd ?? 0)} against the model's ${money(d.implied_value_usd)} implied value — ` +
        `a deviation of ${pct(cc.deviation_pct)}, beyond the ${CROSS_CHECK_THRESHOLD_PCT}% flag threshold.`;
    }
  }

  const livePeerCount = inScope.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0).length;
  const counts = {
    farm: decisions.filter((d) => d.decision === 'farm').length,
    watch: decisions.filter((d) => d.decision === 'watch').length,
    skip: decisions.filter((d) => d.decision === 'skip').length,
  };
  const record: RunRecord = {
    run_at: new Date().toISOString(),
    as_of: date,
    source: snapshot.source,
    model_version: MODEL_VERSION,
    fetched,
    scanned: inScope.length,
    live_peer_count: livePeerCount,
    watchlist_size: watchlist.slugs.length,
    fees_coverage: decisions.filter((d) => d.fees_24h_usd !== null || d.fees_7d_usd !== null).length,
    fees_available: feesAvailable,
    self_check: data.self_check,
    cross_check: crossMeta,
    counts,
    decisions,
  };

  const decisionsDir = join(repo, 'decisions');
  mkdirSync(decisionsDir, { recursive: true });
  writeFileSync(join(decisionsDir, 'latest.json'), `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(join(decisionsDir, `${date}.md`), renderMarkdown(record));
  writeFileSync(
    join(repo, 'dashboard', 'agent-data.js'),
    `window.AGENT_DECISIONS = ${JSON.stringify(record)};\n`,
  );

  process.stdout.write(
    `agent: ${date} — fetched ${fetched}, in scope ${inScope.length}, watchlist ${decisions.length} decided: ${counts.farm} farm, ${counts.watch} watch, ${counts.skip} skip; fees on ${record.fees_coverage}/${decisions.length}; uniswap cross-checks ${crossMeta.checked} ok, ${crossMeta.flagged} flagged; log decisions/${date}.md\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`agent: run failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
