import fs from "fs";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { fetchBands, quoteBand } from "../src/lib/bands";
import { buildLeveragedClose, buildLeveragedOpen, fetchMyPositions, usdcBalance, walletClient } from "../src/lib/trade";
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("keys/authority.json", "utf8"))));
const conn = new Connection(process.env.RPC_URL || "https://api.devnet.solana.com", "confirmed");
const send = async (t: Transaction) => { t.feePayer = kp.publicKey; t.recentBlockhash = (await conn.getLatestBlockhash()).blockhash; t.sign(kp); const s = await conn.sendRawTransaction(t.serialize()); await conn.confirmTransaction(s, "confirmed"); return s; };
(async () => {
  const band = (await fetchBands(conn)).find((b) => !b.resolved && b.endTs - Date.now() / 1000 > 900)!;
  const mid = Math.floor(band.bins.length / 2);
  const q = quoteBand(band.bins.slice(mid - 1, mid + 1), 30);
  const client = walletClient(conn, { publicKey: kp.publicKey } as never);
  const u0 = await usdcBalance(conn, kp.publicKey);
  const { txs, position } = await buildLeveragedOpen(client, kp.publicKey, q, 10, 20);
  for (const t of txs) console.log("sent", await send(t));
  const [p] = (await fetchMyPositions(conn, client, kp.publicKey)).filter((x) => x.address.equals(position));
  console.log("position", position.toBase58(), "value", p.value.toFixed(3), "owed", p.owed.toFixed(3), "margin spent", (u0 - (await usdcBalance(conn, kp.publicKey))).toFixed(3));
  console.log("close", await send(buildLeveragedClose(client, kp.publicKey, p)), "net back", ((await usdcBalance(conn, kp.publicKey)) - u0).toFixed(3));
})().catch((e) => { console.error(String(e).slice(0, 800), JSON.stringify(e.logs ?? []).slice(-1500)); process.exit(1); });
