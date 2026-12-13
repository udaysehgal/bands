// Pure scoring for the Bands scorecard (shared by scripts/scorecard.ts and the page).

export const FEE = 0.02; // pm-AMM fee on a buy
export const EDGE = 0.1; // a range needs a historical rate 10% above its all-in break-even to count as a paper bet
const DAY = 86400;

export type Range = { label: string; lo: number | null; hi: number | null; hist: number; hits: number };
export type ScoredMarket = {
  group: string;
  series: string;
  startTs: number;
  endTs: number;
  spot: number;
  ranges: Range[];
  samples: number;
  winningLeg: number;
  brierOpen: number;
  brierHist: number;
  logLossOpen: number;
  logLossHist: number;
  close: { price: number; at: number; leg: number; agrees: boolean; marginPct: number } | null;
  bets: { leg: number; won: boolean; pnl: number }[];
  excluded?: string;
  misSettled?: { pythPrice: number; memo: string; correctLeg: number };
};

export function parseLabel(label: string): { lo: number | null; hi: number | null } {
  if (label.startsWith("<")) return { lo: null, hi: +label.slice(1) };
  if (label.startsWith(">")) return { lo: +label.slice(1), hi: null };
  const [a, b] = label.split("-");
  return { lo: +a, hi: +b };
}

const inRange = (x: number, { lo, hi }: { lo: number | null; hi: number | null }) => (lo === null || x >= lo) && (hi === null || x < hi);

export function scoreMarket(m: {
  group: string; series: string; startTs: number; endTs: number; spot: number; labels: string[]; winningLeg: number; prices: [number, number][];
  closePrices?: [number, number][];
}): ScoredMarket | null {
  const n = m.labels.length;
  if (n < 2 || m.winningLeg < 0 || m.winningLeg >= n) return null;
  const bounds = m.labels.map(parseLabel);
  const horizon = Math.max(1, Math.round((m.endTs - m.startTs) / 3600));
  // Hourly CoinGecko points from the 30 days before the market opened, keyed by hour.
  const byHour = new Map<number, number>();
  for (const [ms, p] of m.prices) {
    const t = ms / 1000;
    if (t <= m.startTs && t >= m.startTs - 30 * DAY && p > 0) byHour.set(Math.round(t / 3600), p);
  }
  const factors: number[] = [];
  for (const [h, p] of byHour) {
    const later = byHour.get(h + horizon);
    if (later) factors.push(later / p);
  }
  if (factors.length < 100) return null;
  const hits = bounds.map((b) => factors.filter((f) => inRange(f * m.spot, b)).length);
  // Half-count smoothing keeps a range that never happened above zero.
  const hist = hits.map((h) => (h + 0.5) / (factors.length + 0.5 * n));
  const open = 1 / n;
  const w = m.winningLeg;
  const brier = (p: (i: number) => number) => bounds.reduce((s, _, i) => s + (p(i) - (i === w ? 1 : 0)) ** 2, 0);

  // CoinGecko's observation nearest the close (within 5 minutes) audits the settlement.
  let nearest: [number, number] | null = null;
  for (const [ms, p] of m.closePrices || m.prices) {
    const t = ms / 1000;
    if (Math.abs(t - m.endTs) <= 300 && (!nearest || Math.abs(t - m.endTs) < Math.abs(nearest[0] - m.endTs))) nearest = [t, p];
  }
  let close: ScoredMarket["close"] = null;
  if (nearest) {
    const leg = bounds.findIndex((b) => inRange(nearest![1], b));
    const edges = bounds.flatMap((b) => [b.lo, b.hi]).filter((e): e is number => e !== null);
    const marginPct = Math.min(...edges.map((e) => Math.abs(nearest![1] - e) / e)) * 100;
    close = { price: nearest[1], at: nearest[0], leg, agrees: leg === w, marginPct };
  }

  const breakEven = open * (1 + FEE);
  const bets = hist
    .map((h, i) => ({ h, i }))
    .filter(({ h }) => h >= breakEven * (1 + EDGE))
    .map(({ i }) => ({ leg: i, won: i === w, pnl: (i === w ? 1 / breakEven : 0) - 1 }));

  return {
    group: m.group, series: m.series, startTs: m.startTs, endTs: m.endTs, spot: m.spot,
    ranges: m.labels.map((label, i) => ({ label, ...bounds[i], hist: hist[i], hits: hits[i] })),
    samples: factors.length, winningLeg: w,
    brierOpen: brier(() => open), brierHist: brier((i) => hist[i]),
    logLossOpen: -Math.log(open), logLossHist: -Math.log(hist[w]),
    close, bets,
  };
}

export function summarize(ms: ScoredMarket[]) {
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const by = (series?: string) => {
    const set = series ? ms.filter((m) => m.series === series) : ms;
    const bets = set.flatMap((m) => m.bets);
    const bOpen = mean(set.map((m) => m.brierOpen));
    const bHist = mean(set.map((m) => m.brierHist));
    return {
      markets: set.length,
      brierOpen: bOpen,
      brierHist: bHist,
      skill: bOpen && bHist != null ? 1 - bHist / bOpen : null,
      logLossOpen: mean(set.map((m) => m.logLossOpen)),
      logLossHist: mean(set.map((m) => m.logLossHist)),
      histBeatsOpen: set.filter((m) => m.brierHist < m.brierOpen).length,
      audited: set.filter((m) => m.close).length,
      settlementAgrees: set.filter((m) => m.close?.agrees).length,
      misSettled: set.filter((m) => m.misSettled).length,
      nearEdge: set.filter((m) => m.close && !m.close.agrees && !m.misSettled).length,
      maxNearEdgePct: Math.max(0, ...set.filter((m) => m.close && !m.close.agrees && !m.misSettled).map((m) => m.close!.marginPct)),
      disagreements: set.filter((m) => m.close && !m.close.agrees).map((m) => ({ group: m.group, marginPct: m.close!.marginPct })),
      bets: bets.length,
      betsWon: bets.filter((b) => b.won).length,
      pnl: bets.reduce((s, b) => s + b.pnl, 0),
    };
  };
  return { all: by(), hourly: by("1h"), daily: by("1d"), fee: FEE, edge: EDGE };
}
