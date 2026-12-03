// Token Launch Radar — agent decision rules (ETHGlobal Agentic Markets, Day 1).
//
// The valuation itself lives in lib/model.ts and is NOT touched here.
// This file only turns a priced watchlist row into one action — watch /
// farm / skip — with a reason built from the row's own numbers.
//
// The gates are fixed and written down below; no protocol name is ever
// special-cased and no threshold is tuned per row. Every row is judged
// by the same gate, and the reason always cites the numbers that fired.
//
//   farm  — the launch would be worth chasing now:
//           implied value >= $100M, peer confidence medium or high
//           (at least 3 traded peers behind the multiple), and TVL
//           not bleeding (7d change >= -10%).
//   skip  — not worth attention this round:
//           implied value < $10M (too small to matter), OR no traded
//           peer at all behind the multiple (confidence "none" — the
//           price is a guess, not a market read), OR TVL down 30%+
//           in 7 days (capital is leaving faster than any farm plan
//           can follow).
//   watch — everything else: real value, but either the peer evidence
//           is thin, the value is mid-sized, or momentum is soft, so
//           keep it on the board and re-price it next run instead of
//           acting now.
//
// Fees (DefiLlama 24h / 7d, when reported) are shown as context in the
// reason but never gate a decision: fee coverage is patchy across the
// watchlist, and a missing fee number must not become a fake signal.

import type { BoardRow } from '../lib/model.ts';
import type { CrossCheckRecord } from './crosscheck.ts';

export type Decision = 'farm' | 'watch' | 'skip';

export interface PrevDecision {
  decision: Decision;
  implied_value_usd: number;
}

export interface DecisionEntry {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  fees_24h_usd: number | null;
  fees_7d_usd: number | null;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  peer_multiple: number;
  peer_sample: number;
  confidence: string;
  decision: Decision;
  reason: string;
  /** Uniswap cross-check (Day 2). decide() is pure and always leaves
   *  this null; run.ts fills it in after the live pool fetch. */
  cross_check: CrossCheckRecord | null;
  prev_decision: Decision | null;
  prev_implied_value_usd: number | null;
  implied_change_pct: number | null;
}

const FARM_IMPLIED_MIN = 100_000_000;
const SKIP_IMPLIED_MAX = 10_000_000;
const FARM_MOMENTUM_MIN = -10;
const SKIP_MOMENTUM_MAX = -30;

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

function feesText(fees24h: number | null, fees7d: number | null): string {
  if (fees24h === null && fees7d === null) return 'fees not reported by DefiLlama';
  const parts: string[] = [];
  if (fees24h !== null) parts.push(`24h fees ${money(fees24h)}`);
  if (fees7d !== null) parts.push(`7d fees ${money(fees7d)}`);
  return parts.join(', ');
}

/** One decision for one priced watchlist row. Pure function: no I/O. */
export function decide(
  row: BoardRow,
  fees: { fees24h: number | null; fees7d: number | null },
  prev: PrevDecision | null,
): DecisionEntry {
  const momentum = typeof row.change_7d === 'number' && Number.isFinite(row.change_7d) ? row.change_7d : null;
  const base = `${money(row.implied_value_usd)} implied (range ${money(row.implied_low_usd)}–${money(row.implied_high_usd)}), `
    + `TVL ${money(row.tvl_usd)}, 7d ${pct(momentum)}, peer ×${row.peer_multiple.toFixed(2)} from ${row.peer_sample} traded peer${row.peer_sample === 1 ? '' : 's'} (confidence ${row.confidence}), ${feesText(fees.fees24h, fees.fees7d)}`;

  let decision: Decision;
  let why: string;
  if (row.tvl_usd <= 0) {
    decision = 'skip';
    why = `DefiLlama no longer reports any TVL for this protocol — there is nothing to price. It may have shut down, rebranded, or moved under another listing; verify before removing it from the watchlist.`;
  } else if (row.implied_value_usd < SKIP_IMPLIED_MAX) {
    decision = 'skip';
    why = `Implied value ${money(row.implied_value_usd)} is under the $${SKIP_IMPLIED_MAX / 1_000_000}M floor — too small to chase even if a token launches.`;
  } else if (row.confidence === 'none') {
    decision = 'skip';
    why = `No traded peer in its category, so the ${money(row.implied_value_usd)} implied value is a guess with no market read behind it.`;
  } else if (momentum !== null && momentum <= SKIP_MOMENTUM_MAX) {
    decision = 'skip';
    why = `TVL down ${pct(momentum)} in 7 days — capital is leaving faster than a farm plan can follow.`;
  } else if (
    row.implied_value_usd >= FARM_IMPLIED_MIN &&
    (row.confidence === 'medium' || row.confidence === 'high') &&
    momentum !== null && momentum >= FARM_MOMENTUM_MIN
  ) {
    decision = 'farm';
    why = `Implied value ${money(row.implied_value_usd)} clears the $${FARM_IMPLIED_MIN / 1_000_000}M bar on ${row.peer_sample} traded peers (confidence ${row.confidence}) and TVL is holding (7d ${pct(momentum)}) — worth active farming now.`;
  } else {
    decision = 'watch';
    const thin = row.confidence === 'low' ? `peer evidence is thin (${row.peer_sample} traded peer${row.peer_sample === 1 ? '' : 's'}, confidence low)` : null;
    const mid = row.implied_value_usd < FARM_IMPLIED_MIN ? `implied value ${money(row.implied_value_usd)} is below the $${FARM_IMPLIED_MIN / 1_000_000}M farm bar` : null;
    const soft = momentum !== null && momentum < FARM_MOMENTUM_MIN ? `momentum is soft (7d ${pct(momentum)})` : null;
    const bits = [thin, mid, soft].filter((b): b is string => b !== null);
    why = bits.length > 0
      ? `Real value, but ${bits.join('; ')} — keep on the board and re-price next run instead of acting now.`
      : `Real value with decent evidence — keep on the board and re-price next run instead of acting now.`;
  }

  const prevImplied = prev?.implied_value_usd ?? null;
  const impliedChangePct =
    prevImplied !== null && prevImplied > 0
      ? Number((((row.implied_value_usd - prevImplied) / prevImplied) * 100).toFixed(1))
      : null;

  return {
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    fees_24h_usd: fees.fees24h,
    fees_7d_usd: fees.fees7d,
    implied_value_usd: row.implied_value_usd,
    implied_low_usd: row.implied_low_usd,
    implied_high_usd: row.implied_high_usd,
    peer_multiple: row.peer_multiple,
    peer_sample: row.peer_sample,
    confidence: row.confidence,
    decision,
    reason: `${why} ${base}.`,
    cross_check: null,
    prev_decision: prev?.decision ?? null,
    prev_implied_value_usd: prevImplied,
    implied_change_pct: impliedChangePct,
  };
}
