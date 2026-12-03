// One-time: create the devnet lending pool for mUSDC and seed it.
import fs from "fs";
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as M from "../src/lib/margin";

const PID = new PublicKey("119EAM85bKVCDXYW6V3q5uShnADENC1RNsHzzNejU1y");
const MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("keys/authority.json", "utf8"))));
const conn = new Connection(process.env.RPC_URL || "https://api.devnet.solana.com", "confirmed");
(async () => {
  const pool = M.poolPda(MINT, PID);
  const vault = getAssociatedTokenAddressSync(MINT, pool, true);
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 300000 }), createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, vault, pool, MINT)];
  if (!(await conn.getAccountInfo(pool))) ixs.push(M.initPoolIx(kp.publicKey, MINT, { maxLevBps: 30000, maintBps: 11000, closeBuffer: 600, rateBpsPerHour: 10 }, PID));
  ixs.push(M.depositIx(kp.publicKey, MINT, Number(process.env.SEED || 400) * 1e6, PID));
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(...ixs), [kp]);
  console.log("pool", pool.toBase58(), "vault", vault.toBase58(), "sig", sig);
  console.log(M.decodePool((await conn.getAccountInfo(pool))!.data));
})().catch((e) => { console.error(e); process.exit(1); });
