# Bands

**Bet on where SOL closes, not just which way.** Drag a price range on the chart, see the
chance and the payout, buy it in one click, with up to 3× leverage.

Every prediction market on Solana asks *up or down?* Bands asks *where?* Each market splits
the next close into 8–10 price ranges. You pick any run of adjacent ranges, and your stake
buys equal shares in each one, so the band pays the same wherever inside it the price lands.
Narrow band, big multiple; wide band, likely win.

Live on devnet: https://bands-topaz.vercel.app . Built for the Solana *Perps & Prediction Markets* hackathon.

## What's new here

1. **Range (distribution) markets on a pm-AMM.** Each series (next hour, daily close) is
   a PREDICT pm-AMM *group market*, with one leg per price range. Range edges are lognormal
   quantiles of the realised-vol forecast, so every range opens at exactly 1/N, which is
   the group-market seeding rule turned into a fair starting distribution.
2. **One-click band buys.** The client splits the stake across legs so each leg returns the
   same number of shares (an iterative split on the pm-AMM's own curve), packs two swaps
   per transaction and signs them all at once.
3. **Leverage on prediction shares, with no oracle.** `bands-margin` is a small Solana program
   that lends test USDC from a pool and buys the legs via CPI into pm-AMM. Liquidation
   *sells first and checks after*: if the real proceeds are above maintenance, the whole
   transaction reverts (`Healthy`). The sale is the price check. Positions are wound down
   10 minutes before the close, before the pm-AMM's liquidity (L₀·√(T−t)) dries up.
4. **A keeper that runs the whole book:** it opens the hourly and daily series, makes markets
   toward a lognormal fair value from the live Pyth price, liquidates and winds down leveraged
   positions, settles from the on-chain Pyth `PriceUpdateV2` account with a memo receipt, and
   collects LP residuals.

## Addresses (devnet)

| | |
|---|---|
| pm-AMM program (PREDICT) | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| bands-margin program | `119EAM85bKVCDXYW6V3q5uShnADENC1RNsHzzNejU1y` |
| Keeper / market authority | `GZ5o8dEoBhR3cY58aRYFTU5zjA95QrXbkyhUENfy62E4` |
| Test USDC mint | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |
| Pyth SOL/USD (PriceUpdateV2) | `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE` |

## Try it

1. Switch Phantom (or any Wallet Standard wallet) to **devnet** and get a little devnet SOL.
2. Open the app, connect, and press **Get test USDC**.
3. Drag across the ranges on the right of the chart, set a stake, and press **Buy**.
4. Pick 2× or 3× to buy a 1–2 range band on margin; **Sell** closes it any time before wind-down.
5. After the close, the keeper settles within about 20 s; press **Claim**.

## Layout

```
src/app/page.tsx          the app: chart, ticket, your ranges, leveraged ranges
src/components/BandChart  SVG price line + range ladder with drag-to-select
src/lib/bands.ts          fetch groups → bands, band quotes (equal-shares split)
src/lib/trade.ts          transaction builders: band buy, leveraged open/close, holdings
src/lib/margin.ts         bands-margin client (instructions, PDAs, account decoding)
src/lib/pmHelpers.ts      pm-AMM math: market state, swap quotes, price after a buy
keeper/keeper.cjs         series opener, market maker, liquidator, settlement, collection
keeper/pyth.cjs           on-chain Pyth PriceUpdateV2 decoder
programs/bands-margin     the leverage program (native solana-program + borsh)
scripts/margin-local.ts   local-validator tests for the margin program
scripts/e2e-*.ts          devnet end-to-end: buy, claim, leveraged open/close
LEVERAGE.md               leverage design notes
```

## Long Tail feature · Range Check

Open `/range-check` to choose a SOL closing range, compare its historical hit rate with the break-even rate of a paper position, and reveal the archived settlement.

**How CoinGecko API is used.** The server requests 30 days of SOL/USD history ending at market open. It projects consecutive one-hour returns from the opening SOL price and counts closes inside the selected range. Set `COINGECKO_API_KEY` for authenticated history if needed.

**How Solana is used.** Range bounds, opening reference, expiry and the result come directly from PREDICT pm-AMM group and leg accounts on Solana devnet. Positions use hypothetical all-in costs and payouts.

**Built during Long Tail.** The Range Check page, data endpoint, calculations, and Scorecard are the new feature. The audit also led to a keeper fix for the top range. Bands' original market, keeper, and trading interface predate this feature.

**Scorecard.** `/scorecard` checks every settled Bands market against CoinGecko. It audits each settlement against CoinGecko's SOL/USD price at the close. It scores two forecasts on the real outcomes with Brier scores: the market's opening odds and Range Check's historical frequencies. It also runs a fee-aware paper strategy. `npx tsx scripts/scorecard.ts` rebuilds `public/scorecard.json` from devnet group accounts and CoinGecko's `/coins/solana/market_chart/range`. One call covers the history and one call per market covers the price at its close.

Open the [live Scorecard](https://bands-topaz.vercel.app/scorecard) to inspect the 46 audited settlements. Of those, 32 landed in the range implied by the CoinGecko close. Two settled a range below the keeper's recorded Pyth price and exposed the top-range bug. The Scorecard links to both settlement memos.

- [Historical frequency and break-even comparison](docs/range-check-benchmark.png)
- [On-chain settlement result](docs/range-check-settlement.png)
- [Scorecard audit and keeper findings](docs/scorecard-audit.png)

[Narrated demo video (1:06)](https://youtu.be/BwMpJTBTIxw)

## Run locally

```bash
pnpm install
pnpm dev                                  # app on :3000
npx tsx keeper/keeper.cjs                 # needs keys/authority.json (market authority)
```

Optional `.env.local` (copy `.env.example`): `NEXT_PUBLIC_RPC_URL` for the app and `RPC_URL` for the keeper (a private devnet RPC; the public one rate-limits),
`NEXT_PUBLIC_MARGIN_PROGRAM`.

Build the program (devnet needs SBPF v3):

```bash
cd programs/bands-margin && cargo build-sbf --arch v3
```

Test it against a local validator that clones pm-AMM from devnet:

```bash
scripts/local-validator.sh & npx tsx scripts/margin-local.ts
```

Checked on the local validator: more than 3× is refused, 3× opens on 2 legs (~990k CU),
a healthy position can't be liquidated, the owner can close, and wind-down liquidation
leaves no bad debt.

## Honest limits

- Devnet only, with test USDC. Markets are resolved by the keeper (the pm-AMM's resolution is
  authority-based); the settle price and Pyth slot are posted as a memo for anyone to check.
- Each range starts with 40 test USDC of liquidity, so large trades move the odds a lot.
- A leveraged round trip pays the 2% pm-AMM fee on the borrowed amount too: about 6% of the
  stake at 3×.
- Leveraged bands are limited to 2 ranges, because one pm-AMM swap costs ~650k CU.
- Settlement needs a Pyth read close to the close: the keeper only settles from an on-chain
  update published within 5 minutes after `endTs` (Pyth's history APIs now answer
  "unauthorized"). If the keeper was down past that window it logs `settle-missed` and waits
  for a hand-entered price in `data/manual-settle.json`; the memo records the source. One early
  hourly market (`6NDkUZ…`, close 06:20 UTC Dec 3) was settled late, before this guard existed,
  with a later price.
