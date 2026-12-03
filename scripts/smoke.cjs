// Devnet smoke test: create a range group with distribution-shaped seed prices,
// buy a 2-bin band in one tx, report SOL cost and CU.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, ComputeBudgetProgram, Transaction } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const math = require("@pm-amm/sdk/math");

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(__dirname, "../keys/authority.json")))));
const conn = new Connection(RPC, "confirmed");
const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC);

// Lognormal bin probabilities around spot with annualised vol, horizon in seconds.
function binProbs(edges, spot, vol, horizonSecs) {
  const s = vol * Math.sqrt(horizonSecs / (365 * 86400));
  const cdf = (x) => math.capitalPhi(Math.log(x / spot) / s);
  const cuts = [0, ...edges.map(cdf), 1];
  return cuts.slice(1).map((c, i) => c - cuts[i]);
}

async function main() {
  const sol0 = await conn.getBalance(kp.publicKey);
  // Equal-probability bins: edges at lognormal quantiles, so 1/N seeding is fair.
  const spot = 140, N = 6, vol = 0.7, horizon = 900;
  const s = vol * Math.sqrt(horizon / (365 * 86400));
  const edges = [];
  for (let k = 1; k < N; k++) edges.push(+(spot * Math.exp(s * math.phiInv(k / N))).toFixed(2));
  const base = Math.floor(10000 / N);
  const bps = Array(N).fill(base);
  console.log("edges", edges, "bps", bps);
  const labels = ["< " + edges[0], ...edges.slice(1).map((e, i) => edges[i] + "–" + e), "> " + edges[N - 2]];

  const groupId = Math.floor(Math.random() * 2 ** 40);
  const group = client.groupPda(groupId);
  const endTs = Math.floor(Date.now() / 1000) + 900;
  await client.sendIxs([
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
    await client.ix.initializeGroupMarket({ authority: kp.publicKey, groupId, endTs, name: "SOL close · smoke", legCount: 6 }),
  ]);
  const legs = [];
  for (let i = 0; i < 6; i++) {
    const marketId = Math.floor(Math.random() * 2 ** 40);
    const market = client.marketPda(marketId);
    legs.push(market);
    await client.sendIxs([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
      await client.ix.initializeMarket({ authority: kp.publicKey, marketId, endTs, name: labels[i], initialPriceBps: bps[i] }),
      await client.ix.depositLiquidity({ signer: kp.publicKey, market, amount: 20_000_000 }),
      await client.ix.attachLegToGroup({ authority: kp.publicKey, group, market, legIndex: i }),
    ]);
  }
  const sol1 = await conn.getBalance(kp.publicKey);
  console.log("group", group.toBase58(), "SOL spent creating:", (sol0 - sol1) / 1e9);

  const g = await client.fetchGroup(group);
  const prices = [];
  for (const m of legs) {
    const a = await client.fetchMarket(m);
    const lEff = math.i80f48ToNumber(a.lZero) * Math.sqrt(Math.max(1, a.endTs.toNumber() - Date.now() / 1000));
    prices.push(math.priceFromReserves(math.i80f48ToNumber(a.reserveYes) / 1e6, math.i80f48ToNumber(a.reserveNo) / 1e6, lEff / 1e6));
  }
  console.log("legCount", g.legCount, "prices", prices.map((p) => p.toFixed(3)), "sum", prices.reduce((a, b) => a + b).toFixed(3));

  // Band = bins 2,3 (135–145). Split 10 USDC proportional to price -> equal payout in either bin.
  const band = [2, 3];
  const tot = band.reduce((a, i) => a + prices[i], 0);
  const ixs = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 })];
  for (const i of band) {
    const m = legs[i];
    for (const mint of [client.yesMint(m), client.noMint(m)]) {
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, getAssociatedTokenAddressSync(mint, kp.publicKey), kp.publicKey, mint));
    }
    const amt = Math.floor((10 * prices[i] / tot) * 1e6);
    ixs.push(await client.ix.swap({ signer: kp.publicKey, market: m, direction: "usdcToYes", amountIn: amt, minOutput: 1, creatorAuthority: kp.publicKey }));
  }
  const tx = new Transaction().add(...ixs);
  tx.feePayer = kp.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  console.log("band tx bytes", tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length);
  const sim = await conn.simulateTransaction(tx, [kp]);
  console.log("sim CU", sim.value.unitsConsumed, "err", JSON.stringify(sim.value.err));
  const sig = await provider.sendAndConfirm(tx, []);
  console.log("band buy", sig);
  for (const i of band) {
    const bal = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(client.yesMint(legs[i]), kp.publicKey));
    console.log("leg", i, "YES", bal.value.uiAmountString);
  }
  fs.writeFileSync(path.join(__dirname, "../smoke-out.json"), JSON.stringify({ group: group.toBase58(), legs: legs.map(String), endTs }, null, 2));
  console.log("SOL left", (await conn.getBalance(kp.publicKey)) / 1e9);
}
main().catch((e) => { console.error(e); process.exit(1); });
