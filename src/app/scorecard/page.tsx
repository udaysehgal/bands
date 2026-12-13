import Link from "next/link";
import data from "../../../public/scorecard.json";
import type { ScoredMarket } from "@/lib/scorecard";

export const metadata = { title: "Bands Scorecard: settled markets checked against CoinGecko" };

type Summary = {
  markets: number; brierOpen: number; brierHist: number; skill: number; logLossOpen: number; logLossHist: number;
  histBeatsOpen: number; audited: number; settlementAgrees: number; disagreements: { group: string; marginPct: number }[];
  misSettled: number; nearEdge: number; maxNearEdgePct: number;
  bets: number; betsWon: number; pnl: number;
};
const time = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const pct = (n: number, d = 1) => `${(100 * n).toFixed(d)}%`;
const usd = (n: number) => `${n < 0 ? "−" : "+"}$${Math.abs(n).toFixed(2)}`;
const solscan = (a: string) => `https://solscan.io/account/${a}?cluster=devnet`;

export default function Scorecard() {
  const markets = (data.markets as ScoredMarket[]).filter((m) => !m.excluded).sort((a, b) => b.endTs - a.endTs);
  const s = data.summary.all as Summary;
  const mis = markets.filter((m) => m.misSettled);
  const better = s.brierHist < s.brierOpen;
  return <main className="range-check scorecard">
    <header>
      <Link href="/">← Bands</Link> · <Link href="/range-check">Range Check</Link>
      <h1>Scorecard</h1>
      <p>Every settled Bands market on Solana devnet, checked against CoinGecko. Did the keeper settle each one on the right range, and were the odds sound?</p>
    </header>

    <section className="score-findings">
      <article>
        <h2>Settlement audit</h2>
        <p className="big">{s.settlementAgrees} of {s.audited}</p>
        <p>settlements land in the same range as CoinGecko&apos;s SOL/USD price at the close. Hourly ranges are about 0.3% wide, and the keeper settles from Pyth&apos;s on-chain price account. {s.nearEdge} disagreements sit within {s.maxNearEdgePct.toFixed(2)}% of a range edge, where the two sources can differ.</p>
        {mis.length > 0 && <p className="bug"><strong>The audit found a keeper bug.</strong> In {mis.length} markets, the keeper&apos;s own Pyth price, posted in its settlement memo, was above the top range, but the market settled one range lower. The keeper read the top range&apos;s label &quot;&gt;x&quot; as no number, so the top range could never win. It is fixed in <code>keeper/keeper.cjs</code>, and the forecasts below are scored against the range the price actually fell in. Memos: {mis.map((m, i) => <span key={m.group}>{i ? ", " : ""}<a href={`https://solscan.io/tx/${m.misSettled!.memo}?cluster=devnet`} target="_blank" rel="noreferrer">${m.misSettled!.pythPrice.toFixed(2)}</a></span>)}.</p>}
      </article>
      <article>
        <h2>Opening odds vs history</h2>
        <p className="big">{better ? "History wins" : "Opening odds win"}</p>
        <p>Every range opens at 1/N, cut from a lognormal volatility forecast. Range Check&apos;s alternative is the share of SOL&apos;s moves over the same horizon, in the 30 days before the market opened, that closed in each range. Scored on the {s.markets} outcomes, the average Brier score was {s.brierOpen.toFixed(3)} for the opening odds and {s.brierHist.toFixed(3)} for history (lower is better). History beat the opening odds in {s.histBeatsOpen} of {s.markets} markets.</p>
      </article>
      <article>
        <h2>Paper strategy</h2>
        <p className="big">{usd(s.pnl)} on {s.bets} bets</p>
        <p>The strategy buys $1 of a range at its opening price plus the {pct(data.summary.fee, 0)} pool fee whenever history puts its chance at least {pct(data.summary.edge, 0)} above break-even. {s.betsWon} of {s.bets} bets won. With this few wins, one lucky range moves the total, so treat it as a check on the maths, not an edge.</p>
      </article>
    </section>

    <h2 className="score-table-title">Markets</h2>
    <div className="score-scroll">
      <table className="score-table">
        <thead><tr><th>Close (UTC)</th><th>Series</th><th>Settled range</th><th>CoinGecko at close</th><th>History gave the winner</th><th>Opening odds</th></tr></thead>
        <tbody>{markets.map((m) => {
          const win = m.ranges[m.misSettled ? m.misSettled.correctLeg : m.winningLeg];
          return <tr key={m.group}>
            <td><a href={solscan(m.group)} target="_blank" rel="noreferrer">{time.format(new Date(m.endTs * 1000))}</a></td>
            <td>{m.series === "1h" ? "Hourly" : "Daily"}</td>
            <td>{m.misSettled ? <>{m.ranges[m.winningLeg].label} <em className="disagree">should be {win.label}</em></> : win.label}</td>
            <td className={m.close ? (m.close.agrees ? "agree" : "disagree") : ""}>{m.close ? `$${m.close.price.toFixed(2)} ${m.close.agrees ? "✓" : `✗ ${m.close.marginPct.toFixed(2)}% from edge`}` : "no point"}</td>
            <td>{pct(win.hist)}</td>
            <td>{pct(1 / m.ranges.length)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    <footer>
      <p>Built by <code>scripts/scorecard.ts</code> from devnet group accounts and the CoinGecko <code>/coins/solana/market_chart/range</code> endpoint, generated {time.format(new Date(data.generatedAt))} UTC. One early market settled late with a later price is left out. Devnet, test USDC.</p>
    </footer>
  </main>;
}
