// Client for the bands-margin program (leverage on range positions).
import { PublicKey, SystemProgram, TransactionInstruction, type Connection } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { PmAmmClient } from "@pm-amm/sdk";

export const MARGIN_PROGRAM_ID = new PublicKey(process.env.NEXT_PUBLIC_MARGIN_PROGRAM || "119EAM85bKVCDXYW6V3q5uShnADENC1RNsHzzNejU1y");
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

const u8 = (n: number) => Buffer.from([n]);
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number | bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const vecU64 = (xs: (number | bigint)[]) => Buffer.concat([u32(xs.length), ...xs.map(u64)]);

export const poolPda = (mint: PublicKey, pid = MARGIN_PROGRAM_ID) => PublicKey.findProgramAddressSync([Buffer.from("pool"), mint.toBuffer()], pid)[0];
export const lenderPda = (pool: PublicKey, owner: PublicKey, pid = MARGIN_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([Buffer.from("lender"), pool.toBuffer(), owner.toBuffer()], pid)[0];
export const positionPda = (owner: PublicKey, nonce: bigint | number, pid = MARGIN_PROGRAM_ID) =>
  PublicKey.findProgramAddressSync([Buffer.from("pos"), owner.toBuffer(), u64(nonce)], pid)[0];

const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
const w = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });

export function initPoolIx(admin: PublicKey, mint: PublicKey, p: { maxLevBps: number; maintBps: number; closeBuffer: number; rateBpsPerHour: number }, pid = MARGIN_PROGRAM_ID) {
  const pool = poolPda(mint, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [{ pubkey: admin, isSigner: true, isWritable: true }, w(pool), r(mint), r(ata(mint, pool)), r(SystemProgram.programId)],
    data: Buffer.concat([u8(0), u16(p.maxLevBps), u16(p.maintBps), u32(p.closeBuffer), u16(p.rateBpsPerHour)]),
  });
}

export function depositIx(owner: PublicKey, mint: PublicKey, amount: number, pid = MARGIN_PROGRAM_ID) {
  const pool = poolPda(mint, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [{ pubkey: owner, isSigner: true, isWritable: true }, w(pool), w(ata(mint, pool)), w(ata(mint, owner)), w(lenderPda(pool, owner, pid)), r(TOKEN_PROGRAM), r(SystemProgram.programId)],
    data: Buffer.concat([u8(1), u64(amount)]),
  });
}

export function withdrawIx(owner: PublicKey, mint: PublicKey, shares: number, pid = MARGIN_PROGRAM_ID) {
  const pool = poolPda(mint, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [{ pubkey: owner, isSigner: true, isWritable: true }, w(pool), w(ata(mint, pool)), w(ata(mint, owner)), w(lenderPda(pool, owner, pid)), r(TOKEN_PROGRAM)],
    data: Buffer.concat([u8(2), u64(shares)]),
  });
}

/** Accounts shared by open / close / liquidate. Legs are pm-AMM market addresses (1–2). */
function commonKeys(client: PmAmmClient, caller: PublicKey, owner: PublicKey, position: PublicKey, mint: PublicKey, creator: PublicKey, legs: PublicKey[], callerUsdc: boolean, pid: PublicKey) {
  const pool = poolPda(mint, pid);
  const keys = [
    { pubkey: caller, isSigner: true, isWritable: true },
    w(pool),
    w(ata(mint, pool)),
    w(ata(mint, owner)),
    w(position),
    w(ata(mint, position)),
    r(TOKEN_PROGRAM),
    r(SystemProgram.programId),
    r(client.programId),
    r(mint),
    w(ata(mint, PROTOCOL_DAO)),
    w(ata(mint, creator)),
  ];
  if (callerUsdc) keys.push(w(ata(mint, caller)));
  for (const m of legs) {
    keys.push(w(m), w(client.yesMint(m)), w(client.noMint(m)), w(client.marketVault(m)), w(ata(client.yesMint(m), position)), w(ata(client.noMint(m), position)));
  }
  return keys;
}

/** Token accounts the position PDA needs before `open` (create them in an earlier transaction). */
export function positionAtas(client: PmAmmClient, position: PublicKey, mint: PublicKey, legs: PublicKey[]) {
  const out = [{ mint, owner: position, address: ata(mint, position) }];
  for (const m of legs) {
    for (const mm of [client.yesMint(m), client.noMint(m)]) out.push({ mint: mm, owner: position, address: ata(mm, position) });
  }
  return out;
}

export function openIx(client: PmAmmClient, owner: PublicKey, nonce: bigint, mint: PublicKey, creator: PublicKey, legs: PublicKey[], a: { margin: number; borrow: number; amounts: number[]; minOuts: number[] }, pid = MARGIN_PROGRAM_ID) {
  const position = positionPda(owner, nonce, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: commonKeys(client, owner, owner, position, mint, creator, legs, false, pid),
    data: Buffer.concat([u8(3), u64(nonce), u64(a.margin), u64(a.borrow), vecU64(a.amounts), vecU64(a.minOuts)]),
  });
}

export function closeIx(client: PmAmmClient, owner: PublicKey, position: PublicKey, mint: PublicKey, creator: PublicKey, legs: PublicKey[], minOuts: number[], pid = MARGIN_PROGRAM_ID) {
  return new TransactionInstruction({
    programId: pid,
    keys: commonKeys(client, owner, owner, position, mint, creator, legs, false, pid),
    data: Buffer.concat([u8(4), vecU64(minOuts)]),
  });
}

export function liquidateIx(client: PmAmmClient, liquidator: PublicKey, owner: PublicKey, position: PublicKey, mint: PublicKey, creator: PublicKey, legs: PublicKey[], pid = MARGIN_PROGRAM_ID) {
  return new TransactionInstruction({
    programId: pid,
    keys: commonKeys(client, liquidator, owner, position, mint, creator, legs, true, pid),
    data: u8(5),
  });
}

// ---- account decoding (borsh, fixed layout) ----

export type PoolAccount = { admin: PublicKey; mint: PublicKey; vault: PublicKey; totalShares: bigint; totalBorrowed: bigint; badDebt: bigint; maxLevBps: number; maintBps: number; closeBuffer: number; rateBpsPerHour: number };
export function decodePool(d: Buffer): PoolAccount {
  let o = 1;
  const pk = () => { const p = new PublicKey(d.subarray(o, o + 32)); o += 32; return p; };
  const b64 = () => { const v = d.readBigUInt64LE(o); o += 8; return v; };
  const admin = pk(), mint = pk(), vault = pk();
  const totalShares = b64(), totalBorrowed = b64(), badDebt = b64();
  const maxLevBps = d.readUInt16LE(o); o += 2;
  const maintBps = d.readUInt16LE(o); o += 2;
  const closeBuffer = d.readUInt32LE(o); o += 4;
  const rateBpsPerHour = d.readUInt16LE(o);
  return { admin, mint, vault, totalShares, totalBorrowed, badDebt, maxLevBps, maintBps, closeBuffer, rateBpsPerHour };
}

export type PositionAccount = { address: PublicKey; pool: PublicKey; owner: PublicKey; nonce: bigint; endTs: number; openedTs: number; legs: PublicKey[]; margin: bigint; debt: bigint; status: number; proceeds: bigint };
export function decodePosition(address: PublicKey, d: Buffer): PositionAccount {
  let o = 1;
  const pk = () => { const p = new PublicKey(d.subarray(o, o + 32)); o += 32; return p; };
  const pool = pk(), owner = pk();
  const nonce = d.readBigUInt64LE(o); o += 8;
  const endTs = Number(d.readBigInt64LE(o)); o += 8;
  const openedTs = Number(d.readBigInt64LE(o)); o += 8;
  const n = d[o]; o += 1;
  const legsAll = [pk(), pk()];
  const margin = d.readBigUInt64LE(o); o += 8;
  const debt = d.readBigUInt64LE(o); o += 8;
  const status = d[o]; o += 1;
  const proceeds = d.readBigUInt64LE(o);
  return { address, pool, owner, nonce, endTs, openedTs, legs: legsAll.slice(0, n), margin, debt, status, proceeds };
}

export async function fetchPositions(conn: Connection, pid = MARGIN_PROGRAM_ID, owner?: PublicKey) {
  const filters: ({ dataSize: number } | { memcmp: { offset: number; bytes: string } })[] = [{ dataSize: 1 + 32 + 32 + 8 + 8 + 8 + 1 + 64 + 8 + 8 + 1 + 8 + 1 }];
  if (owner) filters.push({ memcmp: { offset: 33, bytes: owner.toBase58() } });
  const accs = await conn.getProgramAccounts(pid, { filters });
  return accs.map((a) => decodePosition(a.pubkey, a.account.data as Buffer));
}
