// Builds public/scorecard.json: every settled Bands market scored against CoinGecko history.
//
//   npx tsx scripts/scorecard.ts
//
// For each settled market it compares two forecasts of the winning range:
//   * the market's opening odds (every range opens at 1/N by construction), and
//   * the historical frequency Range Check shows: how often SOL's move over the same horizon,
//     in the 30 days before the market opened, would have closed inside each range.
// It also audits each settlement against CoinGecko's price nearest the close.

import { writeFileSync } from "node:fs";
import { Connection, PublicKey } from "@solana/web3.js";
import { readClient } from "../src/lib/bands";
import { KEEPER, RPC_URL } from "../src/lib/config";
import { scoreMarket, summarize, type ScoredMarket } from "../src/lib/scorecard";

const LATE_SETTLED = new Set(["6NDkUZ"]); // settled late with a later price before the keeper's 5-minute guard (see README)
// Found by this audit: the keeper's own Pyth price (posted in its settlement memo) was above the
// top range, but a label-parsing bug settled one range low. Fixed in keeper/keeper.cjs on Dec 13.
const MIS_SETTLED: Record<string, { pythPrice: number; memo: string }> = {
  BLQaayCYGQ3dZzZfJ2MFLrmWBhj75wWfdkGnhVNYkn7r: { pythPrice: 68.08141478, memo: "4gaNygTYx9u9DY7ET343fBqYRsjKXcBhWni9FGo8zD46vXpQwcdtoeyUZY6ajZVFXC6MeMYaK3Ftd4NevthCRExG" },
  HbQY2jJHCEkgh7n9GGv4Fm5ddndBwWHPCDczmqD324Hn: { pythPrice: 60.45296509, memo: "3pDwKnn8RXfagEPvnMrAquq5ULKnLM2x8TjG8s2cTUdkTj8KtcD9BpcbGyXQnne4aW8YmV9RXvJnT3E4bf5ypPhF" },
};
const nameStr = (arr: number[]) => Buffer.from(arr).toString("utf8").replace(/\0+$/, "");

async function main() {
  const conn = new Connection(process.env.RPC_URL || RPC_URL, "confirmed");
  const client = readClient(conn);
  const groups = await client.program.account.groupMarket.all([{ memcmp: { offset: 8, bytes: KEEPER.toBase58() } }]);
  const settled = groups
    .map((g) => {
      const [tag, series, endTs, vol, spot] = nameStr(g.account.name as number[]).split("|");
      return tag === "BANDS" && g.account.resolved ? { g, series, endTs: +endTs, vol: +vol, spot: +spot, startTs: g.account.startTs.toNumber() } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x && x.g.account.winningLeg != null)
    .sort((a, b) => a.endTs - b.endTs);
  console.error(`${groups.length} Bands groups, ${settled.length} settled`);

  const from = Math.min(...settled.map((s) => s.startTs)) - 31 * 86400;
  const to = Math.max(...settled.map((s) => s.endTs)) + 3 * 3600;
  const key = process.env.COINGECKO_API_KEY;
  const url = new URL("/api/v3/coins/solana/market_chart/range", key ? "https://pro-api.coingecko.com" : "https://api.coingecko.com");
  url.search = new URLSearchParams({ vs_currency: "usd", from: String(from), to: String(to) }).toString();
  const res = await fetch(url, { headers: key ? { "x-cg-pro-api-key": key } : undefined });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
  const prices: [number, number][] = (await res.json()).prices;
  console.error(`${prices.length} CoinGecko SOL/USD observations`);

  // Prices at each close: a two-hour window returns CoinGecko's point on the hour itself.
  async function closePoints(endTs: number): Promise<[number, number][]> {
    const u = new URL(url);
    u.search = new URLSearchParams({ vs_currency: "usd", from: String(endTs - 3600), to: String(endTs + 3600) }).toString();
    for (let attempt = 1; ; attempt++) {
      const r = await fetch(u, { headers: key ? { "x-cg-pro-api-key": key } : undefined });
      if (r.ok) return (await r.json()).prices;
      if (attempt >= 5) throw new Error(`CoinGecko HTTP ${r.status}`);
      await new Promise((ok) => setTimeout(ok, 20000 * attempt));
    }
  }

  const markets: ScoredMarket[] = [];
  for (const s of settled) {
    const legs = s.g.account.legs.slice(0, s.g.account.legCount) as PublicKey[];
    const infos = await conn.getMultipleAccountsInfo(legs);
    const labels = infos.map((info) => {
      try {
        return info ? nameStr(client.program.coder.accounts.decode("market", info.data).name as number[]) : null;
      } catch {
        return null; // a leg account that was closed after collection
      }
    });
    if (labels.some((l) => !l)) { console.error(`skip ${s.g.publicKey.toBase58()}: unreadable leg`); continue; }
    const closePrices = await closePoints(s.endTs);
    await new Promise((ok) => setTimeout(ok, key ? 150 : 2500));
    const input = {
      group: s.g.publicKey.toBase58(), series: s.series, startTs: s.startTs, endTs: s.endTs, spot: s.spot,
      labels: labels as string[], winningLeg: s.g.account.winningLeg as number, prices, closePrices,
    };
    let scored = scoreMarket(input);
    if (!scored) continue;
    const mis = MIS_SETTLED[scored.group];
    if (mis) {
      // Score the forecasts against the range the keeper's own Pyth price fell in.
      const correctLeg = scored.ranges.findIndex((r) => (r.lo === null || mis.pythPrice >= r.lo) && (r.hi === null || mis.pythPrice < r.hi));
      const settledLeg = scored.winningLeg;
      const close = scored.close;
      scored = scoreMarket({ ...input, winningLeg: correctLeg })!;
      scored.close = close;
      scored.winningLeg = settledLeg;
      scored.misSettled = { ...mis, correctLeg };
    }
    if ([...LATE_SETTLED].some((p) => scored.group.startsWith(p))) scored.excluded = "settled late with a later price";
    markets.push(scored);
  }
  const out = {
    generatedAt: new Date().toISOString(),
    source: { coingecko: `${url.origin}${url.pathname}`, solana: `devnet groupMarket accounts with authority ${KEEPER.toBase58()}` },
    summary: summarize(markets.filter((m) => !m.excluded)),
    markets,
  };
  writeFileSync("public/scorecard.json", JSON.stringify(out));
  console.log(JSON.stringify(out.summary, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
