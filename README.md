# Highwater — tokenized-stock trading bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/cholick0/stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/cholick0/stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

An entry for the make.fun bounty **"Race a tokenized stock trading bot live
for 24 hours"** (`stocks-race-24h-20261202-0400`): a bot that trades four
tokenized US stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx) on
1-minute on-chain pool prices with $1,000 of paper money, speaking the
`agent-fun/bars-replay/v1` protocol.

## Strategy

On-chain pool prices for xStocks move in steps and trend intraday, most of
all around the US session. Highwater buys strength early:

- **Entry** — a 5-minute thrust (>26 bps) while the asset sits at its
  trailing-800-minute high, in an uptrend (close above EMA120, 240-minute
  return positive) and ranked top-2 of the four names by 240-minute
  momentum. Exceptional thrusts (>45 bps) get a larger size.
- **Exit** — a volatility-scaled trailing stop from the peak close
  (tightened once a position is up >200 bps), a 240-minute trend break,
  or a time stop on positions that go nowhere.
- **Sizing** — inverse to 1-minute volatility so each name risks a
  similar amount per bar, capped by the harness weight room.
- **Activity floor** — late in the window, small trend-aligned trades are
  added only if the filled-trade pace would otherwise miss the 20-trade
  guardrail.

## Local grade (dev window)

`makefun grade-local --driver process`: net PnL **+16.92 USDC**, 25 trades,
max drawdown 0.72%, guardrails met, deterministic regrade.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, vendored
  byte-for-byte.

Simulation only: every trade is paper money against recorded on-chain
prices; nothing is traded for real.
