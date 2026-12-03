// Runs the app's own quote + tx builder with a local keypair (stands in for a browser wallet).
import fs from "fs";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { fetchBands, quoteBand } from "../src/lib/bands";
import { buildBandBuy, fetchHoldings, sendAll, usdcBalance, walletClient } from "../src/lib/trade";

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEY || "keys/authority.json", "utf8"))));
const wallet = {
  publicKey: kp.publicKey,
  signTransaction: async <T extends Transaction>(t: T) => { t.partialSign(kp); return t; },
  signAllTransactions: async <T extends Transaction>(ts: T[]) => { ts.forEach((t) => t.partialSign(kp)); return ts; },
};
const conn = new Connection("https://api.devnet.solana.com", "confirmed");
(async () => {
  const bands = await fetchBands(conn);
  const band = bands.find((b) => !b.resolved && b.endTs > Date.now() / 1000 + 120);
  if (!band) throw new Error("no live band");
  const [a, b] = (process.env.SEL || "1,2").split(",").map(Number);
  const stake = +(process.env.STAKE || 10);
  const q = quoteBand(band.bins.slice(a, b + 1), stake);
  console.log("band", band.group.toBase58(), "bins", band.bins.map((x) => `${x.label}:${x.price.toFixed(3)}`).join(" "));
  console.log("quote", q.legs.map((l) => ({ leg: l.bin.label, in: l.amountIn / 1e6, shares: (l.shares / 1e6).toFixed(3) })), "payout", q.payout.toFixed(3), "x", q.multiple.toFixed(2));
  const before = await usdcBalance(conn, kp.publicKey);
  const client = walletClient(conn, wallet as never);
  const sigs = await sendAll(conn, wallet as never, await buildBandBuy(client, kp.publicKey, q));
  console.log("sigs", sigs);
  const h = await fetchHoldings(conn, client, kp.publicKey, [band]);
  console.log("holdings", h.get(band.group.toBase58()), "usdc spent", (before - (await usdcBalance(conn, kp.publicKey))).toFixed(3));
})().catch((e) => { console.error(e); process.exit(1); });
