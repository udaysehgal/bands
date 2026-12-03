// Read Pyth's on-chain SOL/USD PriceUpdateV2 account (same address on devnet and mainnet).
const { PublicKey } = require("@solana/web3.js");
const SOL_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

function decodePriceUpdateV2(data) {
  let o = 8 + 32; // discriminator + write_authority
  const vl = data[o];
  o += vl === 0 ? 2 : 1; // Partial{num_signatures} | Full
  o += 32; // feed_id
  const price = data.readBigInt64LE(o); o += 8;
  const conf = data.readBigUInt64LE(o); o += 8;
  const expo = data.readInt32LE(o); o += 4;
  const publishTime = Number(data.readBigInt64LE(o)); o += 8;
  o += 8 + 8 + 8; // prev_publish_time, ema_price, ema_conf
  const postedSlot = Number(data.readBigUInt64LE(o));
  return { price: Number(price) * 10 ** expo, conf: Number(conf) * 10 ** expo, publishTime, postedSlot, verified: vl === 1 };
}

async function readPyth(conn) {
  const res = await conn.getAccountInfoAndContext(SOL_FEED, "confirmed");
  if (!res.value) throw new Error("Pyth feed account missing");
  return { ...decodePriceUpdateV2(res.value.data), slot: res.context.slot };
}

module.exports = { SOL_FEED, decodePriceUpdateV2, readPyth };
