export type PricePoint = [number, number];
export type Bounds = { lo: number | null; hi: number | null };

export function hourlyReturns(prices: PricePoint[], marketOpenedAt: number) {
  const samples = new Map<number, number>();
  for (const [milliseconds, price] of prices) {
    if (!Number.isFinite(milliseconds) || !Number.isFinite(price) || price <= 0) continue;
    const seconds = milliseconds / 1000;
    if (seconds <= marketOpenedAt) samples.set(seconds, price);
  }
  const returns: number[] = [];
  for (const [seconds, price] of samples) {
    const previous = samples.get(seconds - 3600);
    if (previous) returns.push(price / previous);
  }
  return returns;
}

export function rangeFrequency(returns: number[], spot: number, { lo, hi }: Bounds) {
  if (!Number.isFinite(spot) || spot <= 0 || !returns.length) return null;
  const hits = returns.filter((factor) => {
    const close = factor * spot;
    return (lo === null || close >= lo) && (hi === null || close < hi);
  }).length;
  return { hits, total: returns.length, rate: hits / returns.length };
}
