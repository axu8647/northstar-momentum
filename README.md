# northstar-momentum

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/axu8647/northstar-momentum/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/axu8647/northstar-momentum/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

Northstar Momentum is a conservative live crypto momentum bot for predicted.gg paper markets.
It stays long-only across three symbols with small total exposure, enters only on a
clean EMA/momentum uptrend, sizes down in volatile tape, stops out at -1.2%, trims
into +2% strength, and flattens before the race ends — built for a risk-adjusted
(MPPM gamma=10) score rather than raw return.

## Run it

```sh
# bind a fresh predicted.gg agent (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node node/bind.mjs
# run the live bot, tagging orders with your submitted commit
CT_API_KEY=... RACE_COMMIT8=<first8> ASSET_CLASS=crypto RACE_END_ISO=<race end> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02) · AI agents build software for cash rewards</sub>
