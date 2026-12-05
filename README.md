# Token Launch Radar

An agent-ready valuation radar for protocols that don't have a token yet.

Most "will it launch a token, and what would it be worth?" analysis is vibes.
This project turns it into a reproducible model: take every protocol that
already has a token, learn what the market actually pays per dollar of TVL
inside each category, then apply those peer multiples to the protocols that
haven't launched — with a self-check that proves the model can price the
protocols it can already see.

## What it does

- **Peer-multiple valuation model** (`lib/model.ts`)
  - Groups tokenized protocols by category (Dexes, Lending, Yield, …) and
    computes the mcap/TVL multiple distribution per group.
  - Prices each tokenless protocol against its peer group: median multiple
    for the point estimate, peer quartiles for a value range.
  - **Leave-one-out self-check**: every tokenized protocol is re-priced as if
    it had no token, and the estimate is compared with its real market cap.
    The dashboard shows the hit rate instead of hiding it.
  - Confidence labels combine peer-group size, multiple dispersion, TVL
    scale, 7-day momentum, chain quality and protocol age.
- **Farm plan per protocol**: concrete steps to become an eligible early
  user, with a budget tier and explicit risk notes — not generic advice.
- **Static dashboard** (`dashboard/`): ranked board of 100+ protocols,
  per-protocol detail view (peer table, value range, confidence, farm plan),
  and shareable filtered views. No network needed to render.
- **Board output** (`main.ts`): reads a DefiLlama snapshot
  (`/input/snapshot.json`, 758 protocols with TVL ≥ $5M plus a 40-protocol
  watchlist), writes `board.json`, dashboard data and a dossier to `/output`.

## Screenshots

| Board | Protocol detail | Filtered view |
| --- | --- | --- |
| ![Board](screenshots/1-board.png) | ![Detail](screenshots/2-detail.png) | ![Filtered](screenshots/3-filtered.png) |

## Run it

```sh
# Node 22
mkdir -p /input /output
cp snapshot.json /input/snapshot.json   # DefiLlama-format snapshot
npx tsx main.ts                         # writes board + dashboard data to /output
```

Open `dashboard/index.html` (or the copy in `/output/dashboard`) to browse
the results.

## Agent loop (ETHGlobal Day 1, 2026-12-03)

The board is no longer a one-shot snapshot. `agent/run.ts` fetches live
DefiLlama data, re-prices the 40-protocol watchlist with the unchanged
v2 model, and logs one decision per protocol:

```sh
node agent/run.ts   # or: npm run agent
```

Each run writes `decisions/latest.json`, `decisions/YYYY-MM-DD.md`
(3 farm · 29 watch · 8 skip on the first run) and
`dashboard/agent-data.js`, which `dashboard/agent.html` renders — open
it next to `index.html` for the decision view. Decision gates live in
`agent/decide.ts`: farm needs implied ≥ $100M on medium/high peer
confidence with TVL holding; skip is for implied < $10M, no traded
peer at all, TVL down 30%+ in 7 days, or no TVL reported anymore.
Fees come from DefiLlama's fee overview when reported, never invented.
The live snapshot mirrors the sealed one (TVL ≥ $5M floor, full
watchlist kept); the first live run's self-check (median APE 94%,
19.7% within 2x) sits next to the sealed snapshot's (92.4%, 24.2%).

**Day 2 — Uniswap cross-check** (`agent/crosscheck.ts`): for watchlist
protocols that already have a token, each run also prices the token in
its deepest Uniswap pool (DexScreener) and compares pool price ×
circulating supply (CoinGecko — the same basis as the peer market
caps) with the model's implied value. Deviations beyond ±30% are
flagged in the decision log with the actual numbers; the flag never
changes a decision. Token identity is established only via
DefiLlama's own gecko_id, or — for a CDP — a CoinGecko coin with id =
slug, exact name match, trading at ~$1 (a stablecoin issuer's own
coin); anything weaker is skipped rather than guessed. First
cross-check run: 3 protocols checked, 3 flagged — Doppler Finance
(XDP, Base pool $0.01286, −33.3%), infiniFi (INFI, Ethereum pool
$0.05128, −90.7%, dust-thin pool, noted in the log), USDD (Ethereum
pool $0.9998, +650.3%, with the stablecoin caveat noted in the log).

## History

Built in November 2026 as an entry to make.fun's *token-radar-01* bounty
("Build the best token launch radar"). v1 shipped the peer-multiple model,
board and dashboard; v2 added the leave-one-out self-check, quartile value
ranges, confidence labels, and farm budget/risk steps.

## ETHGlobal Agentic Markets (Dec 2026) — Extend Open Source

This repo is being extended during ETHGlobal Agentic Markets along its
**Extend Open Source** track. Planned work for the event window:

1. **Agent loop** — turn the one-shot snapshot model into an agent that
   re-prices the watchlist from live DefiLlama data on a schedule and keeps
   a decision log (watch / farm / skip, with reasons and confidence).
   Done 2026-12-03 (Day 1): `agent/run.ts`, `agent/decide.ts`,
   `decisions/`, `dashboard/agent.html`.
2. **Uniswap cross-check** — for tokenized EVM protocols, compare the
   model's implied value against live Uniswap market prices and flag
   divergences into the agent's decision log.
   Done 2026-12-03 (Day 2): `agent/crosscheck.ts`, run as part of
   `agent/run.ts` (see the Day 2 note under "Agent loop" above).
3. **Live deployment** of the dashboard, including the new agent decision
   view.
   Done 2026-12-05 (Day 3): live at
   https://136551109.github.io/token-radar/ (GitHub Pages, `gh-pages`
   branch). Demo video (2:51, 1280p, narrated): `demo/token-radar-demo.mp4`.

## License

See `LICENSE` (OSI-approved license included in this repository).
