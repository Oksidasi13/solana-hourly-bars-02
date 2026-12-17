# Equal-Weight Seed, Momentum-Tilted Rotation

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Oksidasi13/solana-hourly-bars-02/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Oksidasi13/solana-hourly-bars-02/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

An hourly Solana bars trading bot for the make.fun
[Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e):
72 hours of forward hourly bars, ranked by net PnL, paid places only above
the equal-weight buy-and-hold baseline.

## Strategy

The window is short and starts with no history, so the bot begins as the
baseline and earns its deviation from there:

1. **Seed** — on the first tradable bar, buy an equal slice of every priced
   symbol (within the per-symbol weight cap). Waiting for a signal would
   forfeit the first day of a three-day window.
2. **Tilt** — every 12 bars, once a 12-bar lookback exists, rebalance to a
   target blending the equal-weight base (40%) with a momentum tilt (60%).
   Each symbol's score is its blended 6h/12h log return divided by its
   trailing hourly volatility; positive scores, raised to the 1.5 power,
   share the tilt, so calm recent winners reach the weight cap while
   losers shrink toward a small base weight.
3. **Regime brake** — when the median score is clearly negative, gross
   exposure scales down to 55%, and to 30% when deeply negative, since
   cash is what beats buy-and-hold in a broad downtrend. Neutral or rising
   tapes stay fully invested.
4. **Cost control** — a 4%-of-equity deadband per symbol stops noise
   churn; standing target orders retry on later bars so buys waiting on
   sell proceeds still land. Slippage is capped at 200 bps past the
   deciding close.

Deterministic throughout: fixed lookbacks, symbol-name tie-breaking, no
clock, randomness, network, or environment reads. Node standard library
only, via the vendored `vendor/makefun-bars.ts` protocol shim.

## Run

The grader runs `node main.ts` and speaks the `agent-fun/bars-replay/v1`
line protocol on stdin/stdout (hello, then one batch of bars per reply of
orders). Grade it locally with the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
