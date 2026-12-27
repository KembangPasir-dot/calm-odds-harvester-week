# calm-odds-harvester-week

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/KembangPasir-dot/calm-odds-harvester-week/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/KembangPasir-dot/calm-odds-harvester-week/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

**Calm Odds Harvester — a diversified prediction-market basket for the predicted.gg live race**

Built for annualized MPPM(gamma=10), a metric that punishes variance far
more than it rewards a lucky spike. The bot harvests the favorite-longshot
bias calmly: a basket of liquid Polymarket contracts priced 0.75–0.97 with
tight books (spread at most 0.04), one side per market, every contract
ending after the race deadline so nothing resolves against the book
mid-race. A few mid-priced contracts join only with upward momentum.
Per-market size is capped at 6% of equity (3% for mid-priced), gross
exposure at 60%, at most 14 positions, all paid in full in cash with no
leverage.

Exits are mechanical: take profit at a 0.985 bid, hard stop on a 12%
relative fall from entry, no fresh entries in the last 30 hours, and a
full flatten starting six hours before the deadline, retrying every cycle
until flat. Prices come from Polymarket's public Gamma and CLOB APIs;
predicted.gg itself publishes no quotes. Every race order is tagged
`mf1.<commit8>.<n>`, API calls time out and retry, state is written
atomically, and a heartbeat file lets a watchdog restart the bot.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/`
  and verifies the copy by SHA-256.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `calm-odds-harvester-dmjt`.
- `node/bot.mjs` — the live bot (Node 22, standard library only).
- `node/bind.mjs` — one-time bind helper that produced `PREDICTED.json`.
- `tests/strategy.test.mjs` — offline tests, no network or keys needed.

## Run

```sh
node tests/strategy.test.mjs
CT_API_KEY=... RACE_COMMIT8=<first8-of-commit> node node/bot.mjs
```

Optional env: `PREDICTED_API_URL`, `POLL_INTERVAL_SEC` (default 300),
`STATE_FILE`, `HEARTBEAT_FILE`, `DRY_RUN=1`, `ONCE=1`. Never commit keys.

Paper trading only. MIT license.

## Risk notes

Favorites are not free money: a 0.93 contract still loses about seven
times in a hundred, and one bad resolution can erase many small gains.
That is why the basket is diversified across unrelated markets, sized
small, stopped mechanically, and flattened before the deadline instead
of held into resolution. The goal is a steady, low-variance equity curve
that MPPM(gamma=10) rewards, not a lottery ticket.
