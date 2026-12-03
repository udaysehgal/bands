# Leverage on a band (design)

Goal: buy a range with up to 3× the stake, borrowing test USDC from a lending pool,
with no on-chain price oracle needed for liquidation.

## Program: `bands_margin` (native solana-program, CPI into pm-AMM `swap`)

Accounts
- `Pool` PDA ["pool", usdc_mint]: USDC vault (ATA owned by the pool PDA), total_deposits,
  total_borrowed, lp_supply, params {max_leverage_bps, maint_bps, close_buffer_secs, rate_per_hour_bps}.
- `Position` PDA ["pos", owner, group, nonce]: owner, group, end_ts, legs[≤2] (pm-AMM markets),
  margin, debt, opened_ts. The position PDA owns the YES/NO/USDC token accounts for its legs.

Instructions
1. `deposit / withdraw` (lenders): mUSDC in/out for pool shares.
2. `open(margin, leverage, legs, amounts, min_outs)`: owner sends margin; the pool lends
   margin×(leverage−1); the position PDA buys YES on each leg via CPI (invoke_signed).
   Refused if now > end_ts − close_buffer_secs, or leverage > max.
3. `close()` (owner, any time before expiry): sells every leg via CPI, repays debt + interest,
   sends the rest to the owner.
4. `liquidate()` (anyone, keeper in practice): sells every leg via CPI, then checks
   - allowed if proceeds < debt × maint_bps (unhealthy), or
   - allowed if now ≥ end_ts − close_buffer_secs (forced wind-down before liquidity dries up).
   Otherwise the whole transaction reverts ("position healthy"). Debt is repaid first,
   the liquidator gets a small fee, the owner gets the rest, and any shortfall is bad debt to the pool.

Why it works without an oracle: the sale itself is the price check. A healthy position
can't be liquidated because the instruction reverts after seeing the real proceeds.

## Limits (from measurements)
- One pm-AMM swap ≈ 600–650k CU, so a 1.4M CU transaction holds two legs:
  leveraged bands are limited to 1–2 ranges.
- pm-AMM liquidity is L0·√(T−t): it shrinks to zero at the close, so every leveraged
  position is wound down `close_buffer_secs` (default 10 min) before the market ends.

## Keeper
Scans positions every 15 s, quotes the sale off-chain (pmHelpers.quoteSwap),
calls `liquidate` when proceeds < debt × maint or the wind-down window starts.
