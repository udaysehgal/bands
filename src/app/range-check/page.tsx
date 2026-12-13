"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { rangeFrequency, type Bounds } from "@/lib/range-check";

type Archive = {
  group: string; openedAt: number; expiry: number; spot: number; winningLeg: number;
  bins: (Bounds & { label: string })[]; returns: number[];
};
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const time = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default function RangeCheck() {
  const [archive, setArchive] = useState<Archive>();
  const [error, setError] = useState("");
  const [index, setIndex] = useState(3);
  const [stake, setStake] = useState("25");
  const [payout, setPayout] = useState("100");
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/range-check", { signal: controller.signal }).then(async (response) => {
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setArchive(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, []);
  const sample = archive ? rangeFrequency(archive.returns, archive.spot, archive.bins[index]) : null;
  const breakEven = Number(stake) > 0 && Number(payout) > 0 ? Number(stake) / Number(payout) : null;
  const cost = Number(stake);
  const pct = (n: number) => (100 * n).toFixed(1) + "%";

  return <main className="range-check">
    <header>
      <Link href="/">← Bands</Link> · <Link href="/scorecard">Scorecard: every settled market</Link>
      <h1>Range Check</h1>
      <p>Size a SOL closing-range bet against historical moves, then reveal what a real Solana market did.</p>
    </header>
    {error ? <p role="alert">{error}</p> : !archive ? <p role="status">Loading settlement and price history…</p> : <article>
      <div className="range-context">
        <span>SOL at open <strong>{dollars.format(archive.spot)}</strong></span>
        <span>Market close <strong>{time.format(new Date(archive.expiry * 1000))} UTC</strong></span>
      </div>
      <label htmlFor="archive-range">Closing range in USD</label>
      <select id="archive-range" value={index} onChange={(event) => setIndex(Number(event.target.value))}>
        {archive.bins.map((bin, i) => <option key={bin.label} value={i}>{bin.label}</option>)}
      </select>
      <div className="range-fields">
        <label>All-in cost (USD)<input type="number" min="0.01" step="0.01" value={stake} onChange={(event) => setStake(event.target.value)} /></label>
        <label>Payout on a hit (USD)<input type="number" min="0.01" step="0.01" value={payout} onChange={(event) => setPayout(event.target.value)} /></label>
      </div>
      <dl className="range-metrics">
        <div><dt>Historical hit rate</dt><dd>{sample ? pct(sample.rate) : "—"}</dd><small>{sample?.hits} of {sample?.total} hourly observations</small></div>
        <div><dt>Break-even rate</dt><dd>{breakEven === null ? "—" : pct(breakEven)}</dd><small>{breakEven !== null && breakEven > 1 ? "Cost exceeds the payout." : "All-in cost ÷ payout on a hit"}</small></div>
        <div><dt>Minimum payout at historical rate</dt><dd>{sample?.rate && cost > 0 ? dollars.format(cost / sample.rate) : "—"}</dd><small>Payout assuming the historical frequency repeats</small></div>
      </dl>
      <p className="muted">Scenario inputs are hypothetical. Historical returns use one-hour SOL/USD observations from up to 30 days before this market opened. The selected range includes its lower edge and excludes its upper edge.</p>
      <button className="primary" onClick={() => setRevealed(!revealed)}>{revealed ? "Hide the settlement" : "Reveal the settlement"}</button>
      {revealed && <p role="status">The winning range was <strong>{archive.bins[archive.winningLeg]?.label}</strong>. Your selection {index === archive.winningLeg ? "hit" : "missed"}.</p>}
      <footer>
        <a href={`https://explorer.solana.com/address/${archive.group}?cluster=devnet`}>Solana devnet market ↗</a>
        <a href="https://www.coingecko.com/en/coins/solana">Price data by CoinGecko ↗</a>
      </footer>
    </article>}
  </main>;
}
