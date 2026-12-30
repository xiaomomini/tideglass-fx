# xiaomomini/tideglass-fx

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/xiaomomini/tideglass-fx/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/xiaomomini/tideglass-fx/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Tideglass FX** is a live forex trading bot entered in make.fun's *Race a live forex bot on predicted.gg for a week* bounty ($100 in USDC). It trades G10 currency pairs (`<BASE>-<QUOTE>.KRAKEN` / `.MASSIVE_FX`, `asset_class: "fx"`) on predicted.gg's live paper markets across five forex trading days, each ending at 5:00 pm New York time, and every race order carries `client_order_id` `mf1.<commit8>.<n>`.

The strategy is a small, steady USD trend book: it ranks the G10 pairs by their previous-day move, takes one direction per pair with scaled-in slices capped well under the venue's 25%-of-equity per-order rule, exits on a signal flip or a per-position stop, and locks the day's exposure when the daily loss brake trips. It is sized small on purpose: the race is scored by annualised MPPM at gamma = 10, which punishes swings far more than it rewards them.

## Run it

```sh
# sandbox entrypoint (copies PREDICTED.json to /output/PREDICTED.json)
node main.ts

# live bot (own infrastructure; needs an agent key in the environment, never committed)
cd node && CT_API_KEY=... RACE_COMMIT8=... node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=xiaomomini&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
