import fs from "fs";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { fetchBands } from "../src/lib/bands";
import { fetchHoldings, usdcBalance, walletClient } from "../src/lib/trade";
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEY || "keys/authority.json", "utf8"))));
const wallet = { publicKey: kp.publicKey, signTransaction: async (t: Transaction) => { t.partialSign(kp); return t; }, signAllTransactions: async (ts: Transaction[]) => { ts.forEach((t) => t.partialSign(kp)); return ts; } };
const conn = new Connection("https://api.devnet.solana.com", "confirmed");
(async () => {
  const bands = (await fetchBands(conn)).filter((b) => b.resolved);
  const client = walletClient(conn, wallet as never);
  const h = await fetchHoldings(conn, client, kp.publicKey, bands);
  for (const b of bands) {
    const mine = h.get(b.group.toBase58());
    if (!mine) continue;
    console.log("band", b.group.toBase58(), "winner", b.winningLeg, "holdings", mine);
    const before = await usdcBalance(conn, kp.publicKey);
    const r = await client.flows.claimAllGroupWinnings({ legMarkets: b.bins.map((x) => x.market) });
    console.log("claimed legs", r.legsClaimed, "usdc +", ((await usdcBalance(conn, kp.publicKey)) - before).toFixed(4));
  }
})().catch((e) => { console.error(String(e).slice(0, 1500)); process.exit(1); });
