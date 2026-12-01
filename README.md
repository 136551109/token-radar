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
2. **Uniswap cross-check** — for tokenized EVM protocols, compare the
   model's implied value against live Uniswap market prices and flag
   divergences into the agent's decision log.
3. **Live deployment** of the dashboard, including the new agent decision
   view.

## License

See `LICENSE` (OSI-approved license included in this repository).
