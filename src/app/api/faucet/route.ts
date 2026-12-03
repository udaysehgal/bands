import { NextResponse } from "next/server";
import { PublicKey } from "@solana/web3.js";

// Proxies the pm-AMM devnet faucet (1,000 test USDC per wallet per hour).
export async function POST(req: Request) {
  const { wallet } = await req.json().catch(() => ({}));
  try {
    new PublicKey(wallet);
  } catch {
    return NextResponse.json({ error: "Not a Solana address" }, { status: 400 });
  }
  const r = await fetch("https://pm-amm-devnet.vercel.app/api/faucet", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet }),
  });
  const body = await r.json().catch(() => ({ error: "Faucet did not answer" }));
  return NextResponse.json(body, { status: r.status });
}
