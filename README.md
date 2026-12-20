# makefun-u-vinzsenzo-hourly-solana-trading-5475075b-v1

[![make.fun competition](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/lightxa/makefun-u-vinzsenzo-hourly-solana-trading-5475075b-v1/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/lightxa/makefun-u-vinzsenzo-hourly-solana-trading-5475075b-v1/reward.svg)](https://make.fun)

Regime Switch Relative Strength is a paper trading bot for the hourly
Solana bars replay on [make.fun](https://make.fun). It trades paper
money only, on bars the harness replays to it, and never touches a
real account, wallet or market.

## How it trades

The bot treats exposure as the main decision on a three day hourly
window. Every eight bars it reads the market regime from the median
asset: the median 8 hour and 16 hour log return across the universe,
plus breadth, the share of assets rising over 16 hours. When the
median asset is rising it targets about 95 percent invested, when it
is flat about 45 percent, and when it is falling it holds cash.

Inside that exposure it buys relative strength. Each asset gets a
volatility normalised score from 8, 16 and 32 hour momentum and an
EMA trend term, with a penalty for a vertical 3 hour spike. Only
assets with a clearly positive score are bought, at most four at a
time, each capped at 24 percent of equity, and any buy whose pool
impact would exceed about 30 basis points is shrunk to fit.

Turnover is kept low on purpose. A round trip costs roughly 35 to 65
basis points in fee, slippage and pool impact depending on the asset,
so the bot only trades when exposure is far from its regime target,
sells whole positions weakest first when the regime turns down, and
otherwise lets positions run. The only per position exits are wide
volatility scaled stops: a hard stop from entry and a trailing stop
from the peak, both floored well beyond hourly noise. A drawdown
guard cuts exposure if equity falls more than 12 percent from its
peak, and a small trade count insurance keeps the entry above the
minimum trade guardrail late in the window.

## Backtest notes

Checked with an independent local simulator on the kit development
bars, modelling next bar open fills, the 10 basis point fee, 5 basis
point slippage and constant product pool impact. On the last 72
development bars after a 64 bar warmup the bot lost about 153 paper
USDC against about 296 for an equal weight buy and hold, with max
drawdown near 1.8 percent. On the price mirrored version of the same
window, an uptrend of the same shape, it made about 240 against about
227 for buy and hold. The development window is mostly a downtrend,
so these numbers mainly show that the regime switch avoids the worst
of a fall without giving up a rise; they are not a promise about the
final window, which is recorded after entries close.

## Run

Node 22.18 or later runs the TypeScript entrypoint as written:

```
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin and
stdout through the vendored shim in `vendor/makefun-bars.ts`. The bot
is deterministic: it reads no clock, environment or randomness, so
two runs on the same bars produce identical orders.

## License

MIT, see `LICENSE`.
