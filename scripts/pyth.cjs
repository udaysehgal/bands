const { Connection, PublicKey } = require("@solana/web3.js");
const SOL_FEED = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"); // Pyth push feed, shard 0
function decode(data) {
  let o = 8 + 32;
  const vl = data[o]; o += vl === 0 ? 2 : 1;
  o += 32; // feed id
  const price = data.readBigInt64LE(o); o += 8;
  const conf = data.readBigUInt64LE(o); o += 8;
  const expo = data.readInt32LE(o); o += 4;
  const publishTime = Number(data.readBigInt64LE(o));
  return { price: Number(price) * 10 ** expo, conf: Number(conf) * 10 ** expo, publishTime, verification: vl === 1 ? "full" : "partial" };
}
(async () => {
  for (const url of ["https://api.mainnet-beta.solana.com", "https://api.devnet.solana.com"]) {
    const a = await new Connection(url).getAccountInfo(SOL_FEED);
    console.log(url, a ? decode(a.data) : "missing", "now", Math.floor(Date.now() / 1000));
  }
})();
