// Bands keeper: opens SOL range markets on a schedule and settles them from the
// on-chain Pyth SOL/USD account, and winds down / liquidates leveraged positions.
// Run: npx tsx keeper/keeper.cjs [--once]
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, ComputeBudgetProgram, TransactionInstruction } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");
const math = require("@pm-amm/sdk/math");
const { readPyth, SOL_FEED } = require("./pyth.cjs");

// Load .env.local (RPC_URL etc.) without a dependency.
try {
  for (const line of fs.readFileSync(path.join(__dirname, "../.env.local"), "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, "");
  }
} catch {}
process.on("unhandledRejection", (e) => console.error("unhandledRejection", String(e).slice(0, 300)));
process.on("uncaughtException", (e) => console.error("uncaughtException", String(e).slice(0, 300)));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// TS modules shared with the app (run the keeper with tsx so these load).
const M = require("../src/lib/margin");
const { quoteSwap } = require("../src/lib/pmHelpers");
const { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } = require("@solana/spl-token");

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC = new PublicKey(process.env.USDC_MINT || "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const KEY = process.env.KEEPER_KEY || path.join(__dirname, "../keys/authority.json");
const LOG = path.join(__dirname, "../data/keeper-log.jsonl");

// Series the keeper keeps open. One live market per series at a time.
const SERIES = process.env.BANDS_SERIES ? JSON.parse(process.env.BANDS_SERIES) : [
  { id: "1h", label: "SOL · next hour", every: 3600, bins: 8, budgetPerLeg: 40 },
  { id: "1d", label: "SOL · daily close", every: 86400, bins: 10, budgetPerLeg: 40 },
];

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEY))));
const conn = new Connection(RPC, "confirmed");
const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC);

const log = (ev) => {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...ev }) + "\n");
  console.log(new Date().toISOString(), ev.type, JSON.stringify(ev).slice(0, 300));
};
const nameStr = (arr) => Buffer.from(arr).toString("utf8").replace(/\0+$/, "");

// Annualised realised vol from Binance 5m candles (last 24h), clamped.
async function realisedVol() {
  try {
    const r = await fetch("https://api.binance.com/api/v3/klines?symbol=SOLUSDT&interval=5m&limit=288");
    const k = await r.json();
    const c = k.map((x) => +x[4]);
    const rets = c.slice(1).map((v, i) => Math.log(v / c[i]));
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
    return Math.min(1.5, Math.max(0.35, Math.sqrt(v * 288 * 365)));
  } catch {
    return 0.7;
  }
}

// Equal-probability bin edges (lognormal quantiles) so pm-AMM's 1/N seed is fair.
function quantileEdges(spot, vol, horizonSecs, n) {
  const s = vol * Math.sqrt(horizonSecs / (365 * 86400));
  const raw = [];
  for (let k = 1; k < n; k++) raw.push(spot * Math.exp(s * math.phiInv(k / n)));
  const dp = spot < 10 ? 4 : spot < 1000 ? 2 : 0;
  return raw.map((e) => +e.toFixed(dp));
}

// Our groups: authority == keeper, name "BANDS|<series>|<endTs>|<vol>|<spot>".
async function ourGroups() {
  const all = await client.program.account.groupMarket.all([{ memcmp: { offset: 8, bytes: kp.publicKey.toBase58() } }]);
  return all
    .map((g) => {
      const [tag, series, endTs, vol, spot] = nameStr(g.account.name).split("|");
      return tag === "BANDS" ? { pda: g.publicKey, acc: g.account, series, endTs: +endTs, vol: +vol, spot: +spot } : null;
    })
    .filter(Boolean);
}

async function openMarket(series) {
  const now = Math.floor(Date.now() / 1000);
  const endTs = Math.ceil((now + 60) / series.every) * series.every; // next boundary (at least 1 min out)
  const p = await readPyth(conn);
  const vol = await realisedVol();
  const edges = quantileEdges(p.price, vol, endTs - now, series.bins);
  const n = series.bins;
  const labels = [`<${edges[0]}`, ...edges.slice(1).map((e, i) => `${edges[i]}-${e}`), `>${edges[n - 2]}`];
  const groupId = Math.floor(Math.random() * 2 ** 40);
  const group = client.groupPda(groupId);
  const name = `BANDS|${series.id}|${endTs}|${vol.toFixed(3)}|${p.price.toFixed(4)}`;
  await client.sendIxs([
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400000 }),
    await client.ix.initializeGroupMarket({ authority: kp.publicKey, groupId, endTs, name, legCount: n }),
  ]);
  const bps = Math.floor(10000 / n);
  const legs = [];
  for (let i = 0; i < n; i++) {
    const marketId = Math.floor(Math.random() * 2 ** 40);
    const market = client.marketPda(marketId);
    await client.sendIxs([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }),
      await client.ix.initializeMarket({ authority: kp.publicKey, marketId, endTs, name: labels[i], initialPriceBps: bps }),
      await client.ix.depositLiquidity({ signer: kp.publicKey, market, amount: Math.floor(series.budgetPerLeg * 1e6) }),
      await client.ix.attachLegToGroup({ authority: kp.publicKey, group, market, legIndex: i }),
    ]);
    legs.push(market.toBase58());
    await pause(1500);
  }
  log({ type: "open", series: series.id, group: group.toBase58(), endTs, spot: p.price, vol, edges, legs });
}

// Bin index for a settlement price given leg labels.
function winningLeg(labels, price) {
  // Lower edge of each leg after the first: "a-b" -> a, ">a" -> a. (Before Dec 13 the top leg
  // ">a" parsed as NaN, so a close above the top edge settled one range low; see /scorecard.)
  const edges = labels.slice(1).map((l) => (l.startsWith(">") ? +l.slice(1) : +l.split("-")[0]));
  if (edges.some((e) => !Number.isFinite(e))) throw new Error(`Unreadable leg labels: ${labels.join(", ")}`);
  let i = 0;
  while (i < edges.length && price >= edges[i]) i++;
  return i;
}

// Settlement must use the price at the close. The live account only gives the latest
// update, so it is accepted only within SETTLE_MAX_LATE seconds after endTs. If the keeper
// missed that window (it was down), it refuses to settle with a later price; an operator
// can settle by hand with a price taken from a public source, written to
// data/manual-settle.json as { "<group>": { "price": 123.45, "source": "..." } }.
const SETTLE_MAX_LATE = +(process.env.SETTLE_MAX_LATE || 300);
const MANUAL = path.join(__dirname, "../data/manual-settle.json");
const missedLogged = new Set();
async function settlePrice(g) {
  const manual = fs.existsSync(MANUAL) ? JSON.parse(fs.readFileSync(MANUAL, "utf8"))[g.pda.toBase58()] : null;
  if (manual) return { price: +manual.price, conf: 0, publishTime: g.endTs, slot: 0, source: `manual:${manual.source || "operator"}` };
  const p = await readPyth(conn);
  if (p.publishTime < g.endTs) return null; // wait for first update at/after close
  if (p.publishTime > g.endTs + SETTLE_MAX_LATE) {
    if (!missedLogged.has(g.pda.toBase58())) {
      missedLogged.add(g.pda.toBase58());
      log({ type: "settle-missed", group: g.pda.toBase58(), endTs: g.endTs, latestPublishTime: p.publishTime, note: "no Pyth read near the close; add data/manual-settle.json" });
    }
    return null;
  }
  return { ...p, source: "pyth-onchain" };
}

async function settle(g) {
  const p = await settlePrice(g);
  if (!p) return false;
  const legs = g.acc.legs.slice(0, g.acc.legCount);
  const markets = await Promise.all(legs.map((m) => client.fetchMarket(m)));
  const labels = markets.map((m) => nameStr(m.name));
  const win = winningLeg(labels, p.price);
  // Public receipt: settlement inputs written as a memo, signed by the keeper.
  const memo = `BANDS settle group=${g.pda.toBase58()} feed=${SOL_FEED.toBase58()} price=${p.price} conf=${p.conf} publish_time=${p.publishTime} slot=${p.slot} source=${p.source} bin=${win} (${labels[win]})`;
  const memoSig = await client.sendIxs([new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(memo) })]);
  await client.flows.resolveGroup({ group: g.pda, legMarkets: legs, winningLeg: win });
  log({ type: "settle", series: g.series, group: g.pda.toBase58(), endTs: g.endTs, price: p.price, publishTime: p.publishTime, source: p.source, bin: win, label: labels[win], memoSig });
  return true;
}

let lastFaucet = 0;
async function topUp() {
  if (Date.now() - lastFaucet < 61 * 60 * 1000) return;
  lastFaucet = Date.now();
  try {
    const r = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: kp.publicKey.toBase58() }) });
    log({ type: "faucet", status: r.status, body: (await r.text()).slice(0, 120) });
  } catch (e) { log({ type: "error", where: "faucet", msg: String(e).slice(0, 200) }); }
}

// Leverage: wind down positions inside the close buffer, liquidate ones below maintenance.
async function watchPositions() {
  const pid = M.MARGIN_PROGRAM_ID;
  if (pid.equals(PublicKey.default)) return;
  const poolKey = M.poolPda(USDC, pid);
  const poolInfo = await conn.getAccountInfo(poolKey);
  if (!poolInfo) return;
  const pool = M.decodePool(poolInfo.data);
  const open = (await M.fetchPositions(conn, pid)).filter((p) => p.status === 0);
  const now = Math.floor(Date.now() / 1000);
  for (const p of open) {
    try {
      let reason = null;
      if (now >= p.endTs - pool.closeBuffer) reason = "wind-down";
      else {
        const markets = await Promise.all(p.legs.map((l) => client.fetchMarket(l)));
        let cash = 0;
        for (let i = 0; i < p.legs.length; i++) {
          const ata = getAssociatedTokenAddressSync(client.yesMint(p.legs[i]), p.address, true);
          const bal = await conn.getTokenAccountBalance(ata).catch(() => null);
          const shares = bal ? Number(bal.value.amount) : 0;
          if (shares > 0) cash += quoteSwap(markets[i], "yesToUsdc", shares).out;
        }
        const owed = Number(p.debt) * (1 + (pool.rateBpsPerHour / 1e4) * ((now - p.openedTs) / 3600));
        if (cash * 1e4 < owed * pool.maintBps * 1.002) reason = "unhealthy"; // small cushion for quote drift
      }
      if (!reason) continue;
      const callerUsdc = getAssociatedTokenAddressSync(USDC, kp.publicKey);
      const ix = M.liquidateIx(client, kp.publicKey, p.owner, p.address, USDC, kp.publicKey, p.legs, pid);
      const sig = await client.sendIxs([ComputeBudgetProgram.setComputeUnitLimit({ units: 1400000 }), createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, callerUsdc, kp.publicKey, USDC), ix]);
      log({ type: "liquidate", reason, position: p.address.toBase58(), owner: p.owner.toBase58(), sig });
    } catch (e) {
      const msg = String(e.message || e);
      if (!/0x3\b|custom program error: 0x3[^0-9a-f]/.test(msg)) log({ type: "error", where: "liquidate", position: p.address.toBase58(), msg: msg.slice(0, 300) });
    }
  }
}

// Fair-value market making: pull each range's odds toward the lognormal probability
// implied by the live Pyth price, so odds track SOL even with few traders.
const { marketState, priceAfterBuy } = require("../src/lib/pmHelpers");
async function makeMarkets(groups) {
  const now = Math.floor(Date.now() / 1000);
  const live = groups.filter((g) => isComplete(g) && !g.acc.resolved && g.endTs - now > 180);
  if (!live.length) return;
  const p = await readPyth(conn);
  let trades = 0;
  for (const g of live) {
    const legs = g.acc.legs.slice(0, g.acc.legCount);
    const markets = await Promise.all(legs.map((m) => client.fetchMarket(m)));
    const labels = markets.map((m) => nameStr(m.name));
    const edges = labels.slice(1).map((l) => +l.split("-")[0]);
    const s = Math.max(g.vol || 0.6, 0.2) * Math.sqrt((g.endTs - now) / (365 * 86400));
    const cdf = (x) => math.capitalPhi(Math.log(x / p.price) / s);
    const cuts = [0, ...edges.map(cdf), 1];
    const fair = cuts.slice(1).map((c, i) => Math.min(0.97, Math.max(0.01, c - cuts[i])));
    const ranked = markets.map((m, i) => ({ i, m, q: marketState(m, now).price, f: fair[i] })).sort((a, b) => Math.abs(b.q - b.f) - Math.abs(a.q - a.f));
    for (const r of ranked) {
      const gap = r.f - r.q;
      if (Math.abs(gap) < 0.04 || trades >= 3) break;
      // Size the trade on the curve so the price lands ~70% of the way to fair (no overshoot).
      const st = marketState(r.m, now);
      const target = r.q + gap * 0.7;
      let lo = 0, hi = 20e6;
      for (let k = 0; k < 30; k++) {
        const mid = (lo + hi) / 2;
        const pa = priceAfterBuy(st, gap > 0 ? "yes" : "no", mid);
        if (gap > 0 ? pa < target : pa > target) lo = mid; else hi = mid;
      }
      const usd = Math.min(20, lo / 1e6);
      if (usd < 0.2) continue;
      try {
        await client.send.swap(legs[r.i], gap > 0 ? "usdcToYes" : "usdcToNo", Math.floor(usd * 1e6), 1);
        trades++;
        log({ type: "mm", group: g.pda.toBase58(), leg: labels[r.i], market: +r.q.toFixed(3), fair: +r.f.toFixed(3), side: gap > 0 ? "yes" : "no", usd: +usd.toFixed(2) });
      } catch (e) { log({ type: "error", where: "mm", msg: String(e.message || e).slice(0, 200) }); }
      await pause(800);
    }
  }
}

// After settlement: collect the keeper's LP residuals and any winning shares it holds.
async function collect(g) {
  const legs = g.acc.legs.slice(0, g.acc.legCount);
  for (const m of legs) {
    try { await client.send.claimLpResiduals(m); } catch {}
    await pause(500);
  }
  try {
    const r = await client.flows.claimAllGroupWinnings({ legMarkets: legs });
    log({ type: "collect", group: g.pda.toBase58(), legsClaimed: r.legsClaimed });
  } catch (e) { log({ type: "collect", group: g.pda.toBase58(), note: String(e.message || e).slice(0, 120) }); }
}

const isComplete = (g) => g.acc.legs.slice(0, g.acc.legCount).every((l) => !l.equals(PublicKey.default));

async function tick() {
  await topUp();
  try { await watchPositions(); } catch (e) { log({ type: "error", where: "positions", msg: String(e.message || e).slice(0, 300) }); }
  const now = Math.floor(Date.now() / 1000);
  const groups = await ourGroups();
  // A failed open leaves a group with empty leg slots: cancel it (all legs resolve NO, LP funds return).
  for (const g of groups) {
    if (!g.acc.resolved && !isComplete(g) && now > g.endTs + 30) { // pm-AMM only allows cancel after expiry
      try {
        const legs = g.acc.legs.slice(0, g.acc.legCount).map((l) => (l.equals(PublicKey.default) ? null : l));
        await client.flows.resolveGroup({ group: g.pda, legMarkets: legs, winningLeg: null });
        log({ type: "cancel-incomplete", group: g.pda.toBase58() });
      } catch (e) { log({ type: "error", where: "cancel", group: g.pda.toBase58(), msg: String(e.message || e).slice(0, 300) }); }
    }
  }
  for (const g of groups.filter(isComplete)) {
    if (!g.acc.resolved && now >= g.endTs) {
      try { if (await settle(g)) await collect(g); } catch (e) { log({ type: "error", where: "settle", group: g.pda.toBase58(), msg: String(e.message || e).slice(0, 300) }); }
    }
  }
  try { await makeMarkets(groups); } catch (e) { log({ type: "error", where: "mm", msg: String(e.message || e).slice(0, 300) }); }
  for (const s of SERIES) {
    const live = groups.some((g) => g.series === s.id && !g.acc.resolved && (g.endTs > now + 60) && (isComplete(g) || now - g.acc.startTs.toNumber() <= 180));
    if (!live) {
      try { await openMarket(s); } catch (e) { log({ type: "error", where: "open", series: s.id, msg: String(e.message || e).slice(0, 300) }); }
    }
  }
}

(async () => {
  const once = process.argv.includes("--once");
  do {
    try { await tick(); } catch (e) { log({ type: "error", where: "tick", msg: String(e.message || e).slice(0, 300) }); }
    if (!once) await new Promise((r) => setTimeout(r, 20000));
  } while (!once);
})();
