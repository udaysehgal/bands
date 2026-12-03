import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import type { MarketAccount } from "@pm-amm/sdk";
import { marketState, quoteSwap } from "./pmHelpers";
import { KEEPER, PROGRAM_ID, PYTH_SOL_FEED, USDC_MINT } from "./config";

export type Bin = {
  index: number;
  market: PublicKey;
  label: string;
  lo: number | null; // null = open-ended below
  hi: number | null; // null = open-ended above
  price: number; // implied probability
  x: number; // reserveYes (raw micro)
  y: number; // reserveNo (raw micro)
  lEff: number;
  acc: MarketAccount;
};

export type Band = {
  group: PublicKey;
  series: string;
  endTs: number;
  startTs: number;
  vol: number;
  spotAtOpen: number;
  resolved: boolean;
  winningLeg: number | null;
  bins: Bin[];
};

const nameStr = (arr: number[]) => Buffer.from(arr).toString("utf8").replace(/\0+$/, "");

export function readClient(conn: Connection) {
  return PmAmmClient.readOnly(conn, PROGRAM_ID, USDC_MINT);
}

function parseLabel(label: string): { lo: number | null; hi: number | null } {
  if (label.startsWith("<")) return { lo: null, hi: +label.slice(1) };
  if (label.startsWith(">")) return { lo: +label.slice(1), hi: null };
  const [a, b] = label.split("-");
  return { lo: +a, hi: +b };
}

export async function fetchBands(conn: Connection): Promise<Band[]> {
  const client = readClient(conn);
  const groups = (await client.program.account.groupMarket.all([{ memcmp: { offset: 8, bytes: KEEPER.toBase58() } }])).filter((g) =>
    g.account.legs.slice(0, g.account.legCount).every((l: PublicKey) => !l.equals(PublicKey.default)),
  );
  const parsed = groups
    .map((g) => {
      const [tag, series, endTs, vol, spot] = nameStr(g.account.name as number[]).split("|");
      if (tag !== "BANDS") return null;
      return { g, series, endTs: +endTs, vol: +vol, spot: +spot };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);

  const legKeys = parsed.flatMap((p) => p.g.account.legs.slice(0, p.g.account.legCount));
  const infos = await fetchMarketsBatched(client, legKeys);
  const now = Date.now() / 1000;

  return parsed
    .map(({ g, series, endTs, vol, spot }) => {
      const legs = g.account.legs.slice(0, g.account.legCount);
      const bins: Bin[] = legs.map((m, index) => {
        const acc = infos.get(m.toBase58());
        if (!acc) return null as unknown as Bin;
        const label = nameStr(acc.name as number[]);
        const st = marketState(acc as MarketAccount, Math.floor(now));
        return { index, market: m, label, ...parseLabel(label), price: st.price, x: st.x, y: st.y, lEff: st.lEff, acc: acc as MarketAccount };
      });
      if (bins.some((b) => !b)) return null;
      return {
        group: g.publicKey,
        series,
        endTs,
        startTs: g.account.startTs.toNumber(),
        vol,
        spotAtOpen: spot,
        resolved: g.account.resolved,
        winningLeg: g.account.resolved ? g.account.winningLeg : null,
        bins,
      } as Band;
    })
    .filter((b): b is Band => !!b)
    .sort((a, b) => b.endTs - a.endTs);
}

async function fetchMarketsBatched(client: PmAmmClient, keys: PublicKey[]) {
  const out = new Map<string, Awaited<ReturnType<PmAmmClient["fetchMarket"]>> & object>();
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const accs = await client.program.account.market.fetchMultiple(chunk);
    accs.forEach((a, j) => a && out.set(chunk[j].toBase58(), a as never));
  }
  return out;
}

/** Normalised probabilities (the AMM legs drift off Σ=1 between arbitrage). */
export function normalised(bins: Bin[]) {
  const s = bins.reduce((a, b) => a + b.price, 0) || 1;
  return bins.map((b) => b.price / s);
}

export type BandQuote = {
  legs: { bin: Bin; amountIn: number; shares: number; minOut: number }[];
  stake: number; // USDC
  payout: number; // USDC if settlement lands in band (min across legs)
  chance: number; // market-implied probability of the band
  multiple: number;
};

/**
 * Split a stake across the band's legs so the payout is (nearly) the same whichever bin wins.
 * Iterates: start ∝ price, then rebalance toward equal share counts using the AMM curve.
 */
export function quoteBand(bins: Bin[], stakeUsdc: number, slippage = 0.01): BandQuote {
  const raw = stakeUsdc * 1e6;
  let w = bins.map((b) => Math.max(b.price, 1e-4));
  let legs = bins.map((bin) => ({ bin, amountIn: 0, shares: 0, minOut: 0 }));
  for (let iter = 0; iter < 6; iter++) {
    const ws = w.reduce((a, b) => a + b, 0);
    legs = bins.map((bin, i) => {
      const amountIn = Math.floor((raw * w[i]) / ws);
      let output = 0;
      try {
        output = amountIn > 0 ? quoteSwap(bin.acc, "usdcToYes", amountIn).out : 0;
      } catch {
        output = 0;
      }
      return { bin, amountIn, shares: output, minOut: Math.floor(output * (1 - slippage)) };
    });
    const target = legs.reduce((a, l) => a + l.shares, 0) / legs.length;
    w = legs.map((l, i) => w[i] * Math.pow(target / Math.max(l.shares, 1), 0.7));
  }
  const payout = Math.min(...legs.map((l) => l.shares)) / 1e6;
  const chance = bins.reduce((a, b) => a + b.price, 0);
  return { legs, stake: stakeUsdc, payout, chance, multiple: payout / Math.max(stakeUsdc, 1e-9) };
}

export async function readPythPrice(conn: Connection) {
  const info = await conn.getAccountInfo(PYTH_SOL_FEED);
  if (!info) return null;
  const d = info.data;
  let o = 8 + 32;
  o += d[o] === 0 ? 2 : 1;
  o += 32;
  const price = Number(d.readBigInt64LE(o));
  const conf = Number(d.readBigUInt64LE(o + 8));
  const expo = d.readInt32LE(o + 16);
  const publishTime = Number(d.readBigInt64LE(o + 20));
  return { price: price * 10 ** expo, conf: conf * 10 ** expo, publishTime };
}
