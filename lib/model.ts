// Token Launch Radar — valuation model (model v2, "peer-multiple").
//
// Idea: do not invent one flat TVL multiple. The snapshot itself contains
// 144 protocols whose token already trades; their market-cap / TVL ratios,
// grouped by category, are the market's own pricing of a unit of TVL in
// each business type. A pre-token protocol is priced the way the market
// already prices its closest traded peers, then adjusted for three things
// the snapshot also records: 7-day TVL momentum, how long the protocol has
// operated with no token recorded, and how many chains it runs on.
//
//   peerMult   = shrunk category median of (mcap / TVL) over live peers
//                shrink: (n * catMedian + 10 * globalMedian) / (n + 10),
//                capped to [0.04, 1.50]; global median when a category
//                has no traded peer at all. The heavy shrink matters:
//                a category with a single traded peer (Risk Curators has
//                one, near 3x) must not price a whole board off one name.
//   growthMult = 1 + clamp(change_7d, -50, 100) / 100 * 0.35
//   matureMult = 0.75 + 0.25 * min(age_days, 1095) / 1095
//                (age unknown -> 365 days, a neutral middle)
//   chainMult  = 1 + 0.02 * min(chains - 1, 5)
//   implied    = round(TVL * peerMult * growthMult * matureMult * chainMult)
//
// v2 adds three things on top of the same point estimate, all computed
// from the snapshot itself, nothing hand-tuned per protocol:
//   range      — the category's shrunk first/third quartiles of mcap/TVL
//                give an implied low/high around the point estimate, so a
//                row shows the spread its own peers actually trade at.
//   confidence — a label from the peer sample size behind the multiple
//                (none / low / medium / high), printed next to the value.
//   self-check — leave-one-out: every already-traded protocol is priced
//                again as if it were pre-token, with itself removed from
//                its own peer set, and the error against its real market
//                cap is summarised on the dashboard (median estimate /
//                actual ratio, median absolute percentage error, and the
//                share landing within 2x). The dispersion is wide — that
//                is exactly why every row carries its quartile range —
//                and size-matching the peer set was tested against this
//                check and rejected: it scored worse, so the plain
//                category median stays. The model grades itself on data
//                the reader can verify, and loses arguments to it.
//
// No protocol name is ever special-cased: one function prices every row,
// and the dashboard prints this exact formula next to the board.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  peer_multiple: number;
  peer_sample: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  chain_multiplier: number;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  confidence: string;
  farm_steps: string[];
}

export interface SelfCheck {
  sample: number;
  median_ape_pct: number;
  within_2x_pct: number;
  /** Median of (model estimate / real market cap): 1.0 means centred. */
  median_ratio: number;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  scanned: number;
  live_count: number;
  token_no_mcap_count: number;
  pre_token_count: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  global_median_multiple: number;
  self_check: SelfCheck;
  categories: { name: string; multiple: number; sample: number }[];
  rows: BoardRow[];
  live_top: { slug: string; name: string; category: string | null; tvl_usd: number; mcap_usd: number; multiple: number }[];
}

export const MODEL_VERSION = 'peer-multiple-v2';
export const BOARD_ROWS = 240;

const SHRINK_K = 10;
const MULT_FLOOR = 0.04;
const MULT_CAP = 1.5;
const GROWTH_FLOOR = -50;
const GROWTH_CAP = 100;
const GROWTH_WEIGHT = 0.35;
const MATURITY_DAYS = 1095;
const UNKNOWN_AGE_DAYS = 365;

/** Categories that are products of another protocol, not launches of their own. */
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const VERSIONED_NAME = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot is missing protocols or watchlist');
  }
  return raw;
}

/** Records no token at all: no market cap, no CoinGecko id, no symbol. */
export function recordsNoToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Same exclusion logic as the watchlist, usable at any TVL floor. */
export function isLaunchCandidate(p: SnapshotProtocol): boolean {
  if (!recordsNoToken(p)) return false;
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_NAME.test(p.name)) return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_PREFIX.test(p.name)) return false;
  return true;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Linear-interpolated quantile of a sample, q in [0, 1]. */
function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base]! + (sorted[base + 1]! - sorted[base]!) * rest;
}

export interface PeerStat {
  multiple: number;
  sample: number;
  /** Shrunk first/third quartile multiples: the row's value-range basis. */
  low: number;
  high: number;
}

export interface PeerMultiples {
  global: number;
  globalLow: number;
  globalHigh: number;
  byCategory: Map<string, PeerStat>;
}

function clampMult(x: number): number {
  return Math.min(MULT_CAP, Math.max(MULT_FLOOR, x));
}

function shrinkStat(ratios: number[], globalMedian: number, globalLow: number, globalHigh: number): PeerStat {
  const n = ratios.length;
  const shrink = (cat: number, glob: number) => (n * cat + SHRINK_K * glob) / (n + SHRINK_K);
  const multiple = clampMult(shrink(median(ratios), globalMedian));
  const low = Math.min(multiple, clampMult(shrink(quantile(ratios, 0.25), globalLow)));
  const high = Math.max(multiple, clampMult(shrink(quantile(ratios, 0.75), globalHigh)));
  return { multiple, sample: n, low, high };
}

/** Category peer multiples learned from the snapshot's own traded tokens. */
export function peerMultiples(snapshot: Snapshot, excludeSlug?: string): PeerMultiples {
  const live = snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.slug !== excludeSlug,
  );
  const all = live.map((p) => p.mcap_usd! / p.tvl_usd);
  const global = median(all);
  const globalLow = quantile(all, 0.25);
  const globalHigh = quantile(all, 0.75);
  const groups = new Map<string, number[]>();
  for (const p of live) {
    const key = p.category ?? 'Uncategorised';
    const list = groups.get(key) ?? [];
    list.push(p.mcap_usd! / p.tvl_usd);
    groups.set(key, list);
  }
  const byCategory = new Map<string, PeerStat>();
  for (const [key, ratios] of groups) {
    byCategory.set(key, shrinkStat(ratios, global, globalLow, globalHigh));
  }
  return { global, globalLow, globalHigh, byCategory };
}

/** How much evidence stands behind a multiple, from its peer sample size. */
export function confidenceFor(sample: number): string {
  if (sample >= 8) return 'high';
  if (sample >= 3) return 'medium';
  if (sample >= 1) return 'low';
  return 'none';
}

const DAY_MS = 86_400_000;

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const end = Date.parse(`${asOf}T00:00:00Z`);
  const start = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(end) || !Number.isFinite(start)) return null;
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

export interface Priced {
  implied: number;
  impliedLow: number;
  impliedHigh: number;
  confidence: string;
  peerMultiple: number;
  peerSample: number;
  growthMult: number;
  maturityMult: number;
  chainMult: number;
  age: number | null;
}

/** Price one pre-token protocol from the snapshot's own figures only. */
export function priceProtocol(p: SnapshotProtocol, asOf: string, peers: PeerMultiples): Priced {
  const peer = peers.byCategory.get(p.category ?? 'Uncategorised');
  const peerMultiple = peer?.multiple ?? clampMult(peers.global);
  const peerLow = peer?.low ?? clampMult(peers.globalLow);
  const peerHigh = peer?.high ?? clampMult(peers.globalHigh);
  const peerSample = peer?.sample ?? 0;
  const rawGrowth = typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : 0;
  const growth = Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, rawGrowth));
  const growthMult = 1 + (growth / 100) * GROWTH_WEIGHT;
  const age = ageDays(asOf, p.listed_at);
  const ageForModel = age ?? UNKNOWN_AGE_DAYS;
  const maturityMult = 0.75 + 0.25 * (Math.min(ageForModel, MATURITY_DAYS) / MATURITY_DAYS);
  const chainMult = 1 + 0.02 * Math.min(Math.max(p.chains.length - 1, 0), 5);
  const at = (mult: number) => Math.max(1, Math.round(p.tvl_usd * mult * growthMult * maturityMult * chainMult));
  return {
    implied: at(peerMultiple),
    impliedLow: at(peerLow),
    impliedHigh: at(peerHigh),
    confidence: confidenceFor(peerSample),
    peerMultiple,
    peerSample,
    growthMult,
    maturityMult,
    chainMult,
    age,
  };
}

/**
 * Leave-one-out self-check: price every already-traded protocol as if it
 * were pre-token, with itself removed from its own peer set, and compare
 * the model's answer with the market cap the snapshot actually records.
 */
export function selfCheck(snapshot: Snapshot): SelfCheck {
  const live = snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const apes: number[] = [];
  const ratios: number[] = [];
  let within = 0;
  for (const p of live) {
    const peers = peerMultiples(snapshot, p.slug);
    const priced = priceProtocol(p, snapshot.as_of, peers);
    const actual = p.mcap_usd!;
    apes.push(Math.abs(priced.implied - actual) / actual);
    const ratio = priced.implied / actual;
    ratios.push(ratio);
    if (ratio >= 0.5 && ratio <= 2) within += 1;
  }
  return {
    sample: live.length,
    median_ape_pct: Number((median(apes) * 100).toFixed(1)),
    within_2x_pct: Number(((within / live.length) * 100).toFixed(1)),
    median_ratio: Number(median(ratios).toFixed(2)),
  };
}

function money(n: number): string {
  if (n >= 1_000_000_000) return `$${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(0)}M`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

interface Archetype { verb: string; action: string; second: string; gasLow: number; gasHigh: number }
const ARCHETYPES: Record<string, Archetype> = {
  Dexs: { verb: 'trade', action: 'swap spot pairs in normal size', second: 'provide liquidity to one concentrated pool and rebalance it weekly', gasLow: 8, gasHigh: 30 },
  Lending: { verb: 'lend', action: 'supply a blue-chip collateral asset', second: 'run one conservative borrow-and-repay cycle against that supply, keeping health factor above 2', gasLow: 5, gasHigh: 20 },
  Derivatives: { verb: 'trade', action: 'open small perpetual positions with tight size limits', second: 'use a second product surface (options or a second market) at the same small size', gasLow: 10, gasHigh: 35 },
  Yield: { verb: 'deposit', action: 'deposit into the flagship vault', second: 'split a smaller deposit across a second vault with a different strategy', gasLow: 4, gasHigh: 15 },
  'Yield Aggregator': { verb: 'deposit', action: 'deposit into the flagship auto-compounding vault', second: 'rotate a smaller amount into a second vault strategy for one full epoch', gasLow: 4, gasHigh: 15 },
  'Risk Curators': { verb: 'deposit', action: 'deposit into one curated vault after reading its curator risk notes', second: 'add a second curator vault so activity is not tied to a single strategy', gasLow: 4, gasHigh: 15 },
  CDP: { verb: 'mint', action: 'open a small collateralised position and mint against it', second: 'repay and re-open once so the full lifecycle shows on the address', gasLow: 6, gasHigh: 20 },
  Bridge: { verb: 'bridge', action: 'bridge a working amount to a second chain and back', second: 'repeat the route in the opposite direction in a later week', gasLow: 10, gasHigh: 40 },
  RWA: { verb: 'invest', action: 'complete onboarding and hold one tokenised real-world position', second: 'hold through one full yield or reporting cycle without redeeming early', gasLow: 2, gasHigh: 10 },
  Chain: { verb: 'be active', action: 'deploy or use two live dApps on the chain each week', second: 'bridge native assets in and pay gas from real activity, not transfers to yourself', gasLow: 10, gasHigh: 30 },
};
const FALLBACK: Archetype = { verb: 'use the product', action: 'use the core product with a real, modest position', second: 'use a second feature of the same product so the address is not one-dimensional', gasLow: 5, gasHigh: 25 };

/** Concrete farm plan for one protocol: action, cost and time on every step. */
export function farmSteps(p: SnapshotProtocol, implied: number): string[] {
  const arch = ARCHETYPES[p.category ?? ''] ?? FALLBACK;
  const mainChain = p.chains[0] ?? 'its main chain';
  const secondChain = p.chains[1] ?? null;
  const tvl = money(p.tvl_usd);
  const steps = [
    `Start on ${mainChain}: ${arch.action} at ${p.name} (${tvl} TVL today). Budget $200-$1,000 of working capital plus about $5-$25 of gas; the first session takes 30-45 minutes including wallet setup.`,
    `Repeat weekly for 6-8 weeks: ${arch.second}. Fifteen minutes a week is enough; steady, spaced activity over two months reads as a real user, not a one-day snapshot rush.`,
    secondChain !== null
      ? `Use the ${secondChain} deployment too: one ${arch.verb} action there in week two, then monthly. Cross-chain users are a smaller set; extra gas is roughly $3-$15 per session.`
      : `Deepen on ${mainChain} instead of spreading thin: add a second, smaller position in week two and keep both alive for a month. Extra cost is capital only, about 20 minutes of setup.`,
    `Hold a governance-ready address: keep the same wallet active, claim any points or badges ${p.name} issues within a week of each release, and vote in any public governance poll. Ten minutes a month, no capital cost.`,
    `Watch for the launch itself: if a token near this board's ${money(implied)} implied value appears, verify any claim only through ${p.name}'s official channels, never a link from a reply or DM. Budget one hour on claim day and pay gas only after the contract is confirmed.`,
    `Weekly budget, all-in: about $${arch.gasLow}-$${arch.gasHigh} a week in gas and fees plus 15-30 minutes of time. The $200-$1,000 position is working capital that stays yours, not a cost. Across a 6-8 week season that is roughly $${arch.gasLow * 6}-$${arch.gasHigh * 8} of gas total; if one week would cost more than the top of that range, skip the week instead of forcing activity.`,
    `Risk control and stop rule: never grow the ${p.name} position past the starting budget to chase a points season. If the protocol pauses withdrawals, changes its points or terms mid-season, or suffers a contract or bridge incident, stop adding funds the same day, withdraw what can be withdrawn within a week, and save every transaction hash - those records are what any future claim or compensation is checked against.`,
  ];
  return steps;
}

/** Build the ranked board plus everything the dashboard renders. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; data: RadarData } {
  const peers = peerMultiples(snapshot);
  const watch = new Set(snapshot.watchlist);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));

  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  const early = snapshot.protocols
    .filter((p) => !chosen.has(p.slug) && isLaunchCandidate(p) && p.tvl_usd < snapshot.floor_usd)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, Math.max(0, BOARD_ROWS - chosen.size));
  for (const p of early) chosen.set(p.slug, p);

  const priced = [...chosen.values()].map((p) => ({ p, priced: priceProtocol(p, snapshot.as_of, peers) }));
  priced.sort((a, b) => b.priced.implied - a.priced.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const board: BoardRow[] = priced.map(({ p, priced: pr }, i) => ({
    rank: i + 1,
    slug: p.slug,
    name: p.name,
    category: p.category,
    chains: p.chains,
    tvl_usd: p.tvl_usd,
    change_7d: p.change_7d,
    listed_at: p.listed_at,
    age_days: pr.age,
    watchlist: watch.has(p.slug),
    peer_multiple: Number(pr.peerMultiple.toFixed(4)),
    peer_sample: pr.peerSample,
    growth_multiplier: Number(pr.growthMult.toFixed(4)),
    maturity_multiplier: Number(pr.maturityMult.toFixed(4)),
    chain_multiplier: Number(pr.chainMult.toFixed(4)),
    implied_value_usd: pr.implied,
    implied_low_usd: pr.impliedLow,
    implied_high_usd: pr.impliedHigh,
    confidence: pr.confidence,
    farm_steps: farmSteps(p, pr.implied),
  }));

  const live = snapshot.protocols.filter((p) => p.mcap_usd !== null);
  const tokenNoMcap = snapshot.protocols.filter((p) => p.mcap_usd === null && !recordsNoToken(p));
  const preToken = snapshot.protocols.filter((p) => recordsNoToken(p));
  const liveTop = live
    .filter((p) => p.tvl_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 12)
    .map((p) => ({ slug: p.slug, name: p.name, category: p.category, tvl_usd: p.tvl_usd, mcap_usd: p.mcap_usd!, multiple: Number((p.mcap_usd! / p.tvl_usd).toFixed(3)) }));

  const data: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    scanned: snapshot.protocols.length,
    live_count: live.length,
    token_no_mcap_count: tokenNoMcap.length,
    pre_token_count: preToken.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.length - snapshot.watchlist.length,
    global_median_multiple: Number(peers.global.toFixed(4)),
    self_check: selfCheck(snapshot),
    categories: [...peers.byCategory.entries()].map(([name, v]) => ({ name, multiple: Number(v.multiple.toFixed(4)), sample: v.sample })).sort((a, b) => b.sample - a.sample),
    rows: board,
    live_top: liveTop,
  };
  return { board, data };
}

/** The gate's shape, checked before anything is written out. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100) return `board holds ${board.length} rows, needs at least 100`;
  const slugs = new Set(board.map((r) => r.slug));
  for (const slug of snapshot.watchlist) if (!slugs.has(slug)) return `watchlist slug missing: ${slug}`;
  for (let i = 0; i < board.length; i++) {
    const row = board[i]!;
    if (row.rank !== i + 1) return `rank broken at ${row.slug}`;
    if (i > 0 && board[i - 1]!.implied_value_usd < row.implied_value_usd) return `implied value rises at rank ${row.rank}`;
    if (row.implied_low_usd > row.implied_value_usd || row.implied_high_usd < row.implied_value_usd) return `value range broken at ${row.slug}`;
    if (row.farm_steps.length < 3 || row.farm_steps.length > 12) return `farm steps out of range at ${row.slug}`;
    for (const step of row.farm_steps) {
      const len = step.trim().length;
      if (len < 20 || len > 600) return `farm step length ${len} at ${row.slug}`;
    }
  }
  return null;
}

/** data.js for the dashboard: one window.RADAR assignment, no network. */
export function dataScript(data: RadarData): string {
  return `window.RADAR = ${JSON.stringify(data)};\n`;
}
