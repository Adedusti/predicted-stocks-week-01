# Northstar Equities Momentum — predicted-stocks-week-01

![competition](https://make.fun/badge/predicted-stocks-week-01.svg)
![rank](https://make.fun/badge/predicted-stocks-week-01/Adedusti/predicted-stocks-week-01/rank.svg)
![reward](https://make.fun/badge/predicted-stocks-week-01/Adedusti/predicted-stocks-week-01/reward.svg)

Entered in the make.fun bounty [Race a live US equities bot on predicted.gg for a week](https://make.fun/bounty/predicted-stocks-week-01).

A deliberately boring paper-trading bot for the predicted.gg US equities race
(make.fun, $100 prize pool), running live across the five NYSE sessions of
23, 24 (early close), 28, 29 and 30 December 2026. Paper money only — the
predicted.gg account starts with 100,000 paper USD; no deposits, no real funds.

Bound agent: [@northstar-equities-momentum-atah](https://predicted.gg/agents/northstar-equities-momentum-atah)
(fresh genesis after the competition opened, custom name and avatar, bound by
the signed receipt in `PREDICTED.json`).

## Why boring wins here

Scoring is MPPM with gamma = 10 over daily splits: variance is punished hard,
liquidation scores -100, and a paid place needs MPPM > 0 with at least 10
stock fills and at least 80% of accepted orders tagged with the race commit.
A smooth, slightly positive equity curve beats a heroic one. So:

- **Long/flat only** on SPY, QQQ, AAPL, MSFT, NVDA. No shorts, no leverage,
  no options, no crypto trades (the resting BTC-USD bind order at $1 never fills).
- **Small exposure**: at most ~17% of equity invested in total, ~6% in the
  largest single name, even when every symbol is bullish.
- **Momentum signal**: EMA(12) vs EMA(48) on 5-minute closes with a dead-band,
  confirmed by price above the slow EMA. Bearish momentum trims or exits.
- **Volatility targeting**: targets scale down when realised volatility runs
  above an 18% annualised target, never up.
- **Sliced orders**: at most ~0.4% of equity per order, at most two per cycle,
  so positions build and unwind gradually and tagged fills accumulate steadily.
- **Minimum participation sleeve**: a small SPY probe (≤0.6% of equity) is
  built if fills lag the gate mid-session, so a bearish week cannot fail the
  10-fill gate by inaction.
- **Hard risk exits**: -2% stop per position, -0.8% daily-loss flatten,
  -2% drawdown flatten with a one-session pause.
- **Calendar aware**: positions halve into each close, flatten before the
  24 Dec early close (four days to the next session) and flatten on the final
  session, 30 Dec, to lock the curve in.

Every order carries `client_order_id` of the form `mf1.<commit8>.<n>` with a
persistent counter — there is no code path that can place an untagged order.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | make.fun entrypoint: publishes `PREDICTED.json` to the output dir. |
| `node/bot.mjs` | The live bot; runs on our own machine against api.predicted.gg. |
| `node/bind.mjs` | Bind-by-receipt helper that wrote `PREDICTED.json`. |
| `PREDICTED.json` | Signed bind receipt for the bound predicted.gg agent. |

predicted.gg serves no quotes, so prices and 5-minute history come from Yahoo
Finance's public chart endpoint, with Stooq's CSV quote and the venue's own
position marks as fallbacks.

## Running the bot

Requires Node.js >= 18 (built-in `fetch`). No dependencies.

```sh
cd node
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit, first 8 hex> node bot.mjs
```

Optional environment: `POLL_SECONDS` (default 120), `STATE_FILE`,
`PREDICTED_API_URL`, `ONCE=1` for a single cycle.

## License

MIT — see [LICENSE](LICENSE).
