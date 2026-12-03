// Local-validator test for bands-margin. Run scripts/local-validator.sh first.
import fs from "fs";
import { ComputeBudgetProgram, Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, createAssociatedTokenAccountIdempotentInstruction, getAccount } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import { quoteSwap } from "../src/lib/pmHelpers";
import * as M from "../src/lib/margin";

const PID = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("programs/bands-margin/target/deploy/bands_margin-keypair.json", "utf8")))).publicKey;
const conn = new Connection("http://127.0.0.1:8899", "confirmed");
const PM = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const admin = Keypair.generate();
const trader = Keypair.generate();
const liquidator = Keypair.generate();

const send = (ixs: TransactionInstruction[], signers: Keypair[], cu = 1_400_000) =>
  sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs), signers, { commitment: "confirmed" });
const bal = async (a: PublicKey) => Number((await getAccount(conn, a)).amount) / 1e6;
const expectFail = async (p: Promise<unknown>, code: number, what: string) => {
  try { await p; throw new Error(`${what}: expected failure`); } catch (e) {
    const s = String((e as Error).message) + JSON.stringify((e as { logs?: string[] }).logs ?? []);
    if (!s.includes(`custom program error: 0x${code.toString(16)}`)) throw e;
    console.log(`ok  ${what} refused (error ${code})`);
  }
};

async function makeGroup(client: PmAmmClient, durationSecs: number) {
  const endTs = Math.floor(Date.now() / 1000) + durationSecs;
  const groupId = Math.floor(Math.random() * 2 ** 40);
  const group = client.groupPda(groupId);
  await client.sendIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }), await client.ix.initializeGroupMarket({ authority: admin.publicKey, groupId, endTs, name: "BANDS|test", legCount: 2 })]);
  const legs: PublicKey[] = [];
  for (let i = 0; i < 2; i++) {
    const marketId = Math.floor(Math.random() * 2 ** 40);
    const market = client.marketPda(marketId);
    await client.sendIxs([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
      await client.ix.initializeMarket({ authority: admin.publicKey, marketId, endTs, name: i ? ">70" : "<70", initialPriceBps: 5000 }),
      await client.ix.depositLiquidity({ signer: admin.publicKey, market, amount: 300_000_000 }),
      await client.ix.attachLegToGroup({ authority: admin.publicKey, group, market, legIndex: i }),
    ]);
    legs.push(market);
  }
  return { group, legs, endTs };
}

async function openPosition(client: PmAmmClient, mint: PublicKey, legs: PublicKey[], margin: number, borrow: number, nonce: bigint) {
  const position = M.positionPda(trader.publicKey, nonce, PID);
  const atas = M.positionAtas(client, position, mint, legs);
  await send(atas.map((a) => createAssociatedTokenAccountIdempotentInstruction(trader.publicKey, a.address, a.owner, a.mint)), [trader], 400000);
  const total = margin + borrow;
  const amounts = legs.map((_, i) => (i === legs.length - 1 ? total - Math.floor(total / legs.length) * (legs.length - 1) : Math.floor(total / legs.length)));
  const markets = await Promise.all(legs.map((l) => client.fetchMarket(l)));
  const minOuts = amounts.map((a, i) => Math.floor(quoteSwap(markets[i]!, "usdcToYes", a).out * 0.99));
  const sig = await send([M.openIx(client, trader.publicKey, nonce, mint, admin.publicKey, legs, { margin, borrow, amounts, minOuts }, PID)], [trader]);
  return { position, sig, minOuts };
}

(async () => {
  for (const k of [admin, trader, liquidator]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 100 * LAMPORTS_PER_SOL));
  const mint = await createMint(conn, admin, admin.publicKey, null, 6);
  const adminUsdc = await getOrCreateAssociatedTokenAccount(conn, admin, mint, admin.publicKey);
  const traderUsdc = await getOrCreateAssociatedTokenAccount(conn, admin, mint, trader.publicKey);
  const liqUsdc = await getOrCreateAssociatedTokenAccount(conn, admin, mint, liquidator.publicKey);
  await getOrCreateAssociatedTokenAccount(conn, admin, mint, M.PROTOCOL_DAO, true);
  await mintTo(conn, admin, mint, adminUsdc.address, admin, 100_000e6);
  await mintTo(conn, admin, mint, traderUsdc.address, admin, 1_000e6);

  const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(admin), { commitment: "confirmed" }), PM, mint);
  const { legs, endTs } = await makeGroup(client, 900);
  console.log("ok  group with 2 legs, ends", endTs);

  const pool = M.poolPda(mint, PID);
  const poolUsdc = await getOrCreateAssociatedTokenAccount(conn, admin, mint, pool, true);
  // max 3x, maintenance 110% of debt, wind down 120 s before close, 10 bps/hour
  await send([M.initPoolIx(admin.publicKey, mint, { maxLevBps: 30000, maintBps: 11000, closeBuffer: 120, rateBpsPerHour: 10 }, PID)], [admin], 200000);
  await send([M.depositIx(admin.publicKey, mint, 2_000e6, PID)], [admin], 200000);
  console.log("ok  pool funded:", await bal(poolUsdc.address), "USDC");

  await expectFail(openPosition(client, mint, [legs[0]], 10e6, 25e6, BigInt(1)), 1, "4.5x leverage");

  const t0 = await bal(traderUsdc.address);
  const a = await openPosition(client, mint, legs, 10e6, 20e6, BigInt(2));
  const tx = await conn.getTransaction(a.sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
  console.log("ok  opened 3x on 2 legs, CU", tx?.meta?.computeUnitsConsumed, "trader paid", (t0 - (await bal(traderUsdc.address))).toFixed(2), "pool lent", (2000 - (await bal(poolUsdc.address))).toFixed(2));
  const acc = M.decodePosition(a.position, (await conn.getAccountInfo(a.position))!.data);
  console.log("    position debt", Number(acc.debt) / 1e6, "margin", Number(acc.margin) / 1e6, "legs", acc.legs.length);

  await expectFail(send([M.liquidateIx(client, liquidator.publicKey, trader.publicKey, a.position, mint, admin.publicKey, legs, PID)], [liquidator]), 3, "liquidating a healthy position");

  const t1 = await bal(traderUsdc.address);
  await send([M.closeIx(client, trader.publicKey, a.position, mint, admin.publicKey, legs, [0, 0], PID)], [trader]);
  const closed = M.decodePosition(a.position, (await conn.getAccountInfo(a.position))!.data);
  console.log("ok  owner closed: status", closed.status, "proceeds", Number(closed.proceeds) / 1e6, "returned to trader", ((await bal(traderUsdc.address)) - t1).toFixed(3), "pool now", (await bal(poolUsdc.address)).toFixed(3));

  // Wind-down: a short market, open now, liquidate once inside the 120 s buffer.
  const short = await makeGroup(client, 300);
  const b = await openPosition(client, mint, [short.legs[0]], 10e6, 20e6, BigInt(3));
  console.log("ok  opened on a 5-minute market; waiting for the wind-down window");
  const chainNow = async () => (await conn.getBlockTime(await conn.getSlot("confirmed"))) ?? 0;
  while ((await chainNow()) < short.endTs - 115) await new Promise((r) => setTimeout(r, 3000));
  const l0 = await bal(liqUsdc.address);
  await send([M.liquidateIx(client, liquidator.publicKey, trader.publicKey, b.position, mint, admin.publicKey, [short.legs[0]], PID)], [liquidator]);
  const wd = M.decodePosition(b.position, (await conn.getAccountInfo(b.position))!.data);
  console.log("ok  wound down: status", wd.status, "proceeds", Number(wd.proceeds) / 1e6, "liquidator fee", ((await bal(liqUsdc.address)) - l0).toFixed(3));
  const p = M.decodePool((await conn.getAccountInfo(pool))!.data);
  console.log("ok  pool borrowed", Number(p.totalBorrowed) / 1e6, "bad debt", Number(p.badDebt) / 1e6, "cash", await bal(poolUsdc.address));
})().catch((e) => { console.error("FAIL", e, String(e?.message ?? e).slice(0, 600), JSON.stringify(e.logs ?? []).slice(0, 2500)); process.exit(1); });
