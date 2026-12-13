import { Connection, PublicKey } from "@solana/web3.js";
import { readClient } from "@/lib/bands";
import { RPC_URL } from "@/lib/config";
import { hourlyReturns, type PricePoint } from "@/lib/range-check";

const GROUP = "8nsfVy13xEMKXvNbP3rfVmUZvBtPcKtDsoRjvYuEjNCt";
export const revalidate = 300;

export async function GET() {
  try {
    const client = readClient(new Connection(RPC_URL));
    const group = await client.program.account.groupMarket.fetch(new PublicKey(GROUP));
    const [, series, expiry, , spotText] = Buffer.from(group.name as number[]).toString("utf8").replace(/\0+$/, "").split("|");
    if (series !== "1h" || !group.resolved) throw new Error("Invalid market archive");
    const openedAt = group.startTs.toNumber();
    const spot = Number(spotText);
    const markets = await client.program.account.market.fetchMultiple(group.legs.slice(0, group.legCount));
    const bins = markets.map((market) => {
      if (!market) throw new Error("Missing market leg");
      const label = Buffer.from(market.name as number[]).toString("utf8").replace(/\0+$/, "");
      if (label.startsWith("<")) return { label, lo: null, hi: Number(label.slice(1)) };
      if (label.startsWith(">")) return { label, lo: Number(label.slice(1)), hi: null };
      const [lo, hi] = label.split("-").map(Number);
      return { label, lo, hi };
    });
    const key = process.env.COINGECKO_API_KEY;
    const url = new URL("/api/v3/coins/solana/market_chart/range", key ? "https://pro-api.coingecko.com" : "https://api.coingecko.com");
    url.search = new URLSearchParams({ vs_currency: "usd", from: String(openedAt - 30 * 86400), to: String(openedAt) }).toString();
    const history = await fetch(url, { headers: key ? { "x-cg-pro-api-key": key } : undefined, signal: AbortSignal.timeout(6500), next: { revalidate: 3600 } });
    if (!history.ok) throw new Error(`CoinGecko HTTP ${history.status}`);
    const { prices } = await history.json() as { prices: PricePoint[] };
    const returns = hourlyReturns(prices, openedAt);
    if (returns.length < 100) throw new Error("Insufficient matched history");
    return Response.json({ group: GROUP, openedAt, expiry: Number(expiry), spot, winningLeg: group.winningLeg, bins, returns });
  } catch (error) {
    console.error("Range Check data unavailable", error);
    return Response.json({ error: "The market or historical prices are temporarily unavailable." }, { status: 503 });
  }
}
