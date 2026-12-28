# Regime-Gated Momentum + Washout Dip Bot

[![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/permanaraya26-hash/u-luna-dev-hourly-sol-usdc-paper-99f57764/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/permanaraya26-hash/u-luna-dev-hourly-sol-usdc-paper-99f57764/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 27)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764) on [make.fun](https://make.fun/). Paper money only; no real funds are traded.

## Strategy

Momentum only earns its keep in a broad uptrend, so the bot measures the whole
universe's trend first (median 24h return and breadth across the 7 symbols):

- **Strong uptrend** (median 24h > +2%, at least 5 of 7 positive): hold the 4
  strongest symbols by volatility-normalised momentum, inverse-volatility
  sized, up to ~88% exposure, rebalanced every 6 bars.
- **Mild uptrend** (median 24h > +1%, at least 4 of 7 positive): same ranking,
  top 3, only ~25% exposure.
- **Falling tape**: mostly cash. The dip sleeve buys sharp washouts (down at
  least 3% over 6 bars but no longer in freefall), at most 3 positions of 18%
  of equity each, with a +3% take-profit, a -6% stop, and a 24-bar time exit.
- **Guards**: trend positions exit on a -6% hard stop or 7% trailing stop; a
  12% portfolio drawdown guard flattens everything; tiny periodic probe trades
  keep the minimum-trades guardrail reachable in a flat window.

The bot is deterministic (no clock, randomness, or environment reads) and
speaks the `agent-fun/bars-replay/v1` line protocol via the vendored SDK in
`vendor/makefun-bars.ts`. Entrypoint: `main.ts` (Node 22+).

## Practice result (dev window only)

Graded locally with the kit harness on the practice/dev window: net PnL
+187.39 USDC (+1.87%) on 10,000 USDC paper capital, 29 trades, max drawdown
2.44%, versus -869.34 USDC for buy-and-hold on the same window. Practice only:
the final is scored on a later, unseen 72h window.

## License

MIT (see `LICENSE`).
