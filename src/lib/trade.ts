import { ComputeBudgetProgram, Connection, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import { KEEPER, PROGRAM_ID, USDC_MINT } from "./config";
import type { Band, BandQuote } from "./bands";
import * as M from "./margin";
import { quoteSwap } from "./pmHelpers";

export function walletClient(conn: Connection, wallet: AnchorWallet) {
  const provider = new AnchorProvider(conn, wallet, { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
}

// One pm-AMM swap costs ~650k CU, so a 1.4M-CU transaction holds two legs.
const LEGS_PER_TX = 2;

export async function buildBandBuy(client: PmAmmClient, owner: PublicKey, quote: BandQuote) {
  const txs: Transaction[] = [];
  const legs = quote.legs.filter((l) => l.amountIn > 0);
  for (let i = 0; i < legs.length; i += LEGS_PER_TX) {
    const ixs: TransactionInstruction[] = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 })];
    for (const l of legs.slice(i, i + LEGS_PER_TX)) {
      const m = l.bin.market;
      for (const mint of [client.yesMint(m), client.noMint(m)]) {
        ixs.push(createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(mint, owner), owner, mint));
      }
      ixs.push(
        await client.ix.swap({ signer: owner, market: m, direction: "usdcToYes", amountIn: l.amountIn, minOutput: l.minOut, creatorAuthority: KEEPER }),
      );
    }
    txs.push(new Transaction().add(...ixs));
  }
  return txs;
}

export async function sendAll(conn: Connection, wallet: AnchorWallet, txs: Transaction[]) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  txs.forEach((t) => {
    t.feePayer = wallet.publicKey;
    t.recentBlockhash = blockhash;
  });
  const signed = await wallet.signAllTransactions(txs);
  const sigs: string[] = [];
  for (const t of signed) {
    const sig = await conn.sendRawTransaction(t.serialize(), { skipPreflight: false });
    sigs.push(sig);
  }
  await Promise.all(sigs.map((signature) => conn.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed")));
  return sigs;
}

export type Holding = { bin: number; shares: number };

/** YES balances per bin for an owner, across many bands, in one RPC round trip per 100 accounts. */
export async function fetchHoldings(conn: Connection, client: PmAmmClient, owner: PublicKey, bands: Band[]) {
  const keys: { band: string; bin: number; ata: PublicKey }[] = [];
  for (const b of bands) for (const bin of b.bins) keys.push({ band: b.group.toBase58(), bin: bin.index, ata: getAssociatedTokenAddressSync(client.yesMint(bin.market), owner) });
  const out = new Map<string, Holding[]>();
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(chunk.map((k) => k.ata));
    infos.forEach((info, j) => {
      if (!info) return;
      const amount = Number(info.data.readBigUInt64LE(64));
      if (amount === 0) return;
      const k = chunk[j];
      const list = out.get(k.band) ?? [];
      list.push({ bin: k.bin, shares: amount / 1e6 });
      out.set(k.band, list);
    });
  }
  return out;
}

export async function usdcBalance(conn: Connection, owner: PublicKey) {
  const info = await conn.getAccountInfo(getAssociatedTokenAddressSync(USDC_MINT, owner, true));
  return info ? Number(info.data.readBigUInt64LE(64)) / 1e6 : 0;
}

// ---------------- leverage (bands-margin) ----------------

export const LEVERAGE_MAX_LEGS = 2;

/** Two transactions: create the position's token accounts, then open (margin + loan → YES on each leg). */
export async function buildLeveragedOpen(client: PmAmmClient, owner: PublicKey, quote: BandQuote, marginUsdc: number, borrowUsdc: number) {
  const nonce = BigInt(Date.now());
  const position = M.positionPda(owner, nonce);
  const legs = quote.legs.map((l) => l.bin.market);
  const atas = M.positionAtas(client, position, USDC_MINT, legs);
  const setup = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 300_000 }),
    ...atas.map((a) => createAssociatedTokenAccountIdempotentInstruction(owner, a.address, a.owner, a.mint)),
  );
  const margin = Math.floor(marginUsdc * 1e6);
  const borrow = Math.floor(borrowUsdc * 1e6);
  // quote.legs were sized for margin + borrow; trim rounding so Σ amounts ≤ margin + borrow
  const amounts = quote.legs.map((l) => l.amountIn);
  const over = amounts.reduce((a, b) => a + b, 0) - (margin + borrow);
  if (over > 0) amounts[amounts.length - 1] -= over;
  const open = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    M.openIx(client, owner, nonce, USDC_MINT, KEEPER, legs, { margin, borrow, amounts, minOuts: quote.legs.map((l) => l.minOut) }),
  );
  return { txs: [setup, open], position };
}

export type MyPosition = M.PositionAccount & { value: number; owed: number };

/** The owner's open leveraged positions, valued at what selling every leg would pay now. */
export async function fetchMyPositions(conn: Connection, client: PmAmmClient, owner: PublicKey): Promise<MyPosition[]> {
  if (M.MARGIN_PROGRAM_ID.equals(PublicKey.default)) return [];
  const [all, poolInfo] = await Promise.all([M.fetchPositions(conn, M.MARGIN_PROGRAM_ID, owner), conn.getAccountInfo(M.poolPda(USDC_MINT))]);
  const pool = poolInfo ? M.decodePool(poolInfo.data as Buffer) : null;
  const now = Date.now() / 1000;
  const out: MyPosition[] = [];
  for (const p of all.filter((x) => x.status === 0)) {
    let value = 0;
    for (const leg of p.legs) {
      const [m, bal] = await Promise.all([client.fetchMarket(leg), conn.getTokenAccountBalance(getAssociatedTokenAddressSync(client.yesMint(leg), p.address, true)).catch(() => null)]);
      const shares = bal ? Number(bal.value.amount) : 0;
      try {
        if (m && shares > 0) value += quoteSwap(m, "yesToUsdc", shares).out;
      } catch {
        /* market expired */
      }
    }
    const owed = Number(p.debt) * (1 + ((pool?.rateBpsPerHour ?? 0) / 1e4) * ((now - p.openedTs) / 3600));
    out.push({ ...p, value: value / 1e6, owed: owed / 1e6 });
  }
  return out;
}

export function buildLeveragedClose(client: PmAmmClient, owner: PublicKey, p: M.PositionAccount) {
  return new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    createAssociatedTokenAccountIdempotentInstruction(owner, getAssociatedTokenAddressSync(USDC_MINT, owner), owner, USDC_MINT),
    M.closeIx(client, owner, p.address, USDC_MINT, KEEPER, p.legs, p.legs.map(() => 0)),
  );
}

export async function poolInfo(conn: Connection) {
  if (M.MARGIN_PROGRAM_ID.equals(PublicKey.default)) return null;
  const info = await conn.getAccountInfo(M.poolPda(USDC_MINT));
  if (!info) return null;
  const pool = M.decodePool(info.data as Buffer);
  const cash = await usdcBalance(conn, M.poolPda(USDC_MINT)).catch(() => 0);
  return { ...pool, cash };
}
