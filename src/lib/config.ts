import { PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const USDC_MINT = new PublicKey(process.env.NEXT_PUBLIC_USDC_MINT || "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const KEEPER = new PublicKey(process.env.NEXT_PUBLIC_KEEPER || "GZ5o8dEoBhR3cY58aRYFTU5zjA95QrXbkyhUENfy62E4");
export const RPC_URL = process.env.NEXT_PUBLIC_RPC_URL || "https://api.devnet.solana.com";
export const CLUSTER = process.env.NEXT_PUBLIC_CLUSTER || "devnet";
export const PYTH_SOL_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

export const SERIES_LABEL: Record<string, string> = {
  "1h": "Next hour",
  "1d": "Daily close",
};

/** Trading closes this many seconds before the market ends (liquidity collapses at expiry). */
export const TRADING_CUTOFF_SECS = 120;

export const explorerTx = (sig: string) => `https://solscan.io/tx/${sig}?cluster=${CLUSTER}`;
export const explorerAccount = (a: string) => `https://solscan.io/account/${a}?cluster=${CLUSTER}`;
