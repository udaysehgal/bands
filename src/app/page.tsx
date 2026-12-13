"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { BandChart } from "@/components/BandChart";
import { fetchBands, normalised, quoteBand, readPythPrice, type Band } from "@/lib/bands";
import { LEVERAGE_MAX_LEGS, buildBandBuy, buildLeveragedClose, buildLeveragedOpen, fetchHoldings, fetchMyPositions, poolInfo, sendAll, usdcBalance, walletClient, type Holding, type MyPosition } from "@/lib/trade";
import { SERIES_LABEL, TRADING_CUTOFF_SECS, explorerTx } from "@/lib/config";

const usd = (n: number, dp = 2) => "$" + n.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });

function rangeText(band: Band, s: [number, number]) {
  const lo = band.bins[s[0]].lo;
  const hi = band.bins[s[1]].hi;
  if (lo == null && hi == null) return "anywhere";
  if (lo == null) return `below ${usd(hi!)}`;
  if (hi == null) return `above ${usd(lo)}`;
  return `${usd(lo)} to ${usd(hi)}`;
}

function countdown(secs: number) {
  if (secs <= 0) return "closed";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = Math.floor(secs % 60);
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}:${String(s).padStart(2, "0")}`;
}

export default function Home() {
  const { connection } = useConnection();
  const wallet = useAnchorWallet();
  const { publicKey } = useWallet();
  const [bands, setBands] = useState<Band[] | null>(null);
  const [series, setSeries] = useState<string>("1h");
  const [price, setPrice] = useState<number | null>(null);
  const [history, setHistory] = useState<{ t: number; p: number }[]>([]);
  const [selection, setSelection] = useState<[number, number] | null>(null);
  const [stake, setStake] = useState("10");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string; sig?: string } | null>(null);
  const [holdings, setHoldings] = useState<Map<string, Holding[]>>(new Map());
  const [balance, setBalance] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const [lev, setLev] = useState(1);
  const [positions, setPositions] = useState<MyPosition[]>([]);
  const [pool, setPool] = useState<Awaited<ReturnType<typeof poolInfo>>>(null);

  const load = useCallback(async () => {
    try {
      setBands(await fetchBands(connection));
    } catch (e) {
      console.error(e);
      setBands((b) => b ?? []);
    }
  }, [connection]);

  useEffect(() => {
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    const tick = async () => {
      const p = await readPythPrice(connection).catch(() => null);
      if (p) setPrice(p.price);
    };
    tick();
    const t = setInterval(tick, 4000);
    const c = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => {
      clearInterval(t);
      clearInterval(c);
    };
  }, [connection]);

  // Live market for the chosen series, else the latest settled one.
  const band = useMemo(() => {
    const mine = (bands ?? []).filter((b) => b.series === series);
    return mine.find((b) => !b.resolved && b.endTs > now) ?? mine[0] ?? null;
  }, [bands, series, now]);

  useEffect(() => {
    if (!band) return;
    const span = band.endTs - band.startTs;
    const interval = span > 6 * 3600 ? "15m" : "1m";
    const lookback = Math.max(span, 3600);
    const startMs = (band.endTs - lookback * 2) * 1000;
    fetch(`https://api.binance.com/api/v3/klines?symbol=SOLUSDT&interval=${interval}&startTime=${Math.floor(startMs)}&limit=1000`)
      .then((r) => r.json())
      .then((k: [number, string, string, string, string][]) => setHistory(k.map((c) => ({ t: c[0] / 1000, p: +c[4] })).filter((h) => h.t <= band.endTs)))
      .catch(() => setHistory([]));
  }, [band?.group.toBase58(), band?.endTs, band?.startTs, band]);

  useEffect(() => {
    if (!band || selection) return;
    // Default: the two bins around the opening price.
    const mid = Math.floor(band.bins.length / 2);
    setSelection([mid - 1, mid]);
  }, [band, selection]);

  const refreshMine = useCallback(async () => {
    if (!wallet || !bands) return;
    const client = walletClient(connection, wallet);
    setHoldings(await fetchHoldings(connection, client, wallet.publicKey, bands));
    setBalance(await usdcBalance(connection, wallet.publicKey));
    setPositions(await fetchMyPositions(connection, client, wallet.publicKey).catch(() => []));
  }, [wallet, bands, connection]);

  useEffect(() => {
    poolInfo(connection).then(setPool).catch(() => setPool(null));
  }, [connection, bands]);

  useEffect(() => {
    refreshMine();
  }, [refreshMine]);

  const probs = band ? normalised(band.bins) : [];
  const live = band && !band.resolved && band.endTs - now > TRADING_CUTOFF_SECS;
  const stakeNum = Math.max(0, Number(stake) || 0);
  const selLegs = selection ? selection[1] - selection[0] + 1 : 0;
  const levAllowed = !!pool && !!band && !band.resolved && selLegs <= LEVERAGE_MAX_LEGS && band.endTs - now > pool.closeBuffer + 120;
  const levUsed = levAllowed ? lev : 1;
  const borrow = stakeNum * (levUsed - 1);
  const quote = band && selection && stakeNum > 0 ? quoteBand(band.bins.slice(selection[0], selection[1] + 1), stakeNum * levUsed) : null;
  const netPayout = quote ? quote.payout - borrow : 0;
  const chance = band && selection ? probs.slice(selection[0], selection[1] + 1).reduce((a, b) => a + b, 0) : 0;
  const held = band ? new Set((holdings.get(band.group.toBase58()) ?? []).map((h) => h.bin)) : undefined;

  async function buy() {
    if (!wallet || !band || !quote) return;
    setBusy("buy");
    setNotice(null);
    try {
      const client = walletClient(connection, wallet);
      const txs = levUsed > 1 ? (await buildLeveragedOpen(client, wallet.publicKey, quote, stakeNum, borrow)).txs : await buildBandBuy(client, wallet.publicKey, quote);
      const sigs = levUsed > 1 ? await sendInOrder(txs) : await sendAll(connection, wallet, txs);
      setNotice({ kind: "ok", text: `Bought ${rangeText(band, selection!)} for ${usd(stakeNum)}${levUsed > 1 ? ` at ${levUsed}×` : ""}`, sig: sigs[sigs.length - 1] });
      await Promise.all([load(), refreshMine()]);
    } catch (e) {
      setNotice({ kind: "err", text: buyError(e) });
    } finally {
      setBusy(null);
    }
  }

  // Leveraged opens need the position's token accounts to exist first, so send one after the other.
  async function sendInOrder(txs: Parameters<typeof sendAll>[2]) {
    const sigs: string[] = [];
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    txs.forEach((t) => { t.feePayer = wallet!.publicKey; t.recentBlockhash = blockhash; });
    const signed = await wallet!.signAllTransactions(txs);
    for (const t of signed) {
      const sig = await connection.sendRawTransaction(t.serialize());
      await connection.confirmTransaction(sig, "confirmed");
      sigs.push(sig);
    }
    return sigs;
  }

  async function closeLeveraged(p: MyPosition) {
    if (!wallet) return;
    setBusy("close:" + p.address.toBase58());
    setNotice(null);
    try {
      const client = walletClient(connection, wallet);
      const [sig] = await sendAll(connection, wallet, [buildLeveragedClose(client, wallet.publicKey, p)]);
      setNotice({ kind: "ok", text: "Position sold, loan repaid, the rest is in your wallet", sig });
      await refreshMine();
    } catch (e) {
      setNotice({ kind: "err", text: "Close failed: " + String((e as Error).message ?? e).slice(0, 140) });
    } finally {
      setBusy(null);
    }
  }

  async function claim(b: Band) {
    if (!wallet) return;
    setBusy("claim:" + b.group.toBase58());
    setNotice(null);
    try {
      const client = walletClient(connection, wallet);
      await client.flows.claimAllGroupWinnings({ legMarkets: b.bins.map((x) => x.market) });
      setNotice({ kind: "ok", text: "Winnings claimed to your wallet" });
      await refreshMine();
    } catch (e) {
      setNotice({ kind: "err", text: "Claim failed: " + String((e as Error).message ?? e).slice(0, 140) });
    } finally {
      setBusy(null);
    }
  }

  async function faucet() {
    if (!publicKey) return;
    setBusy("faucet");
    const r = await fetch("/api/faucet", { method: "POST", body: JSON.stringify({ wallet: publicKey.toBase58() }) });
    const j = await r.json();
    setNotice(r.ok ? { kind: "ok", text: "1,000 test USDC added", sig: j.signature } : { kind: "err", text: j.error ?? "Faucet refused" });
    setBusy(null);
    refreshMine();
  }

  const myBands = (bands ?? []).filter((b) => holdings.has(b.group.toBase58()));

  return (
    <main className="page">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden />
          <span>Bands</span>
        </div>
        <div className="top-right">
          <Link href="/range-check">Range Check</Link>
          {publicKey && (
            <button className="ghost" onClick={faucet} disabled={busy === "faucet"}>
              {balance == null ? "Get test USDC" : `${usd(balance, 0)} test USDC, top up`}
            </button>
          )}
          <WalletMultiButton />
        </div>
      </header>

      <section className="hero">
        <h1>Where does SOL close?</h1>
        <p className="lede">Pick a price range. If SOL settles inside it, every share pays $1.</p>
      </section>

      <div className="tabs" role="tablist">
        {Object.entries(SERIES_LABEL).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={series === id} className={series === id ? "tab on" : "tab"} onClick={() => { setSeries(id); setSelection(null); }}>
            {label}
          </button>
        ))}
      </div>

      {bands == null && <p className="muted pad">Loading markets…</p>}
      {bands && !band && <p className="muted pad">No market in this series yet. The keeper opens one at the start of each period.</p>}

      {band && (
        <div className="grid">
          <section className="chart-card">
            <div className="chart-head">
              <div>
                <div className="spot">{price ? usd(price) : "…"}</div>
                <div className="muted small">SOL/USD, Pyth on-chain</div>
              </div>
              <div className="right">
                <div className="clock">{band.resolved ? "settled" : countdown(band.endTs - now)}</div>
                <div className="muted small">
                  closes {new Date(band.endTs * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </div>
              </div>
            </div>
            <BandChart
              bins={band.bins}
              probs={probs}
              history={history}
              livePrice={price}
              endTs={band.endTs}
              selection={selection}
              onSelect={setSelection}
              winningLeg={band.winningLeg}
              holdings={held}
            />
            <p className="muted small hint">Drag across the bars to set your range. Bar length is the market&apos;s chance for that range.</p>
          </section>

          <section className="ticket">
            {band.resolved ? (
              <div>
                <h2>Settled at {band.bins[band.winningLeg!].label.replace("-", " to ")}</h2>
                <p className="muted">Shares in the winning range pay $1 each. Others pay nothing.</p>
              </div>
            ) : selection ? (
              <>
                <h2 className="range"><span>{rangeText(band, selection)}</span></h2>
                <dl className="stats">
                  <div>
                    <dt>Market chance</dt>
                    <dd>{Math.round(chance * 100)}%</dd>
                  </div>
                  <div>
                    <dt>{levUsed > 1 ? "Worth if it lands" : "Pays if it lands"}</dt>
                    <dd>{quote ? usd(netPayout) : "–"}</dd>
                  </div>
                  <div>
                    <dt>Multiple</dt>
                    <dd>{quote && stakeNum > 0 ? (netPayout / stakeNum).toFixed(2) + "×" : "–"}</dd>
                  </div>
                </dl>
                <label className="stake">
                  <span>Stake</span>
                  <div className="stake-row">
                    <span className="cur">$</span>
                    <input inputMode="decimal" value={stake} onChange={(e) => setStake(e.target.value.replace(/[^0-9.]/g, ""))} aria-label="Stake in test USDC" />
                    {[5, 25, 100].map((v) => (
                      <button key={v} className="chip" onClick={() => setStake(String(v))}>
                        {v}
                      </button>
                    ))}
                  </div>
                </label>
                {pool && (
                  <div className="lev">
                    <div className="lev-row" role="radiogroup" aria-label="Leverage">
                      {[1, 2, 3].map((l) => (
                        <button key={l} role="radio" aria-checked={levUsed === l} className={levUsed === l ? "lev-opt on" : "lev-opt"} disabled={l > 1 && !levAllowed} onClick={() => setLev(l)}>
                          {l}×
                        </button>
                      ))}
                    </div>
                    <p className="muted small lev-note">
                      {!levAllowed && selLegs > LEVERAGE_MAX_LEGS
                        ? "Leverage works on ranges of one or two bars."
                        : !levAllowed
                          ? "Leverage closes 10 minutes before the market does."
                          : levUsed > 1
                            ? `Borrows ${usd(borrow)} from the pool. Sold automatically 10 minutes before the close, or earlier if it falls below 110% of the loan.`
                            : "Borrow from the lending pool to buy more of a narrow range."}
                    </p>
                  </div>
                )}
                {!publicKey ? (
                  <WalletMultiButton>Connect wallet to buy</WalletMultiButton>
                ) : (
                  <button className="primary" disabled={!live || !quote || busy === "buy" || (balance != null && stakeNum > balance)} onClick={buy}>
                    {!live ? "Trading closed" : busy === "buy" ? "Confirm in wallet…" : balance != null && stakeNum > balance ? "Not enough test USDC" : `Buy range for ${usd(stakeNum)}`}
                  </button>
                )}
                <p className="muted small">
                  {quote && quote.legs.length > 2 ? `${Math.ceil(quote.legs.length / 2)} transactions, one approval. ` : ""}Devnet, test USDC only. 2% fee to the pool.
                </p>
              </>
            ) : null}
            {notice && (
              <p className={notice.kind === "ok" ? "notice ok" : "notice err"} role="status">
                {notice.text}
                {notice.sig && (
                  <>
                    {" "}
                    <a href={explorerTx(notice.sig)} target="_blank" rel="noreferrer">
                      View transaction
                    </a>
                  </>
                )}
              </p>
            )}
          </section>
        </div>
      )}

      {myBands.length > 0 && (
        <section className="mine">
          <h2>Your ranges</h2>
          <ul>
            {myBands.map((b) => {
              const hs = (holdings.get(b.group.toBase58()) ?? []).sort((a, c) => a.bin - c.bin);
              const s: [number, number] = [hs[0].bin, hs[hs.length - 1].bin];
              const won = b.resolved ? hs.find((h) => h.bin === b.winningLeg) : undefined;
              return (
                <li key={b.group.toBase58()} className="pos">
                  <div>
                    <div className="pos-range">{rangeText(b, s)}</div>
                    <div className="muted small">
                      {SERIES_LABEL[b.series] ?? b.series}, closes {new Date(b.endTs * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    </div>
                  </div>
                  <div className="pos-right">
                    {!b.resolved && <span className="muted">pays up to {usd(Math.max(...hs.map((h) => h.shares)))}</span>}
                    {b.resolved && won && (
                      <button className="primary small-btn" onClick={() => claim(b)} disabled={busy === "claim:" + b.group.toBase58()}>
                        Claim {usd(won.shares)}
                      </button>
                    )}
                    {b.resolved && !won && <span className="lost">Missed</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {positions.length > 0 && (
        <section className="mine">
          <h2>Leveraged ranges</h2>
          <ul>
            {positions.map((p) => {
              const b = (bands ?? []).find((x) => x.bins.some((bin) => bin.market.equals(p.legs[0])));
              const idx = b ? p.legs.map((l) => b.bins.findIndex((bin) => bin.market.equals(l))).sort((x, y) => x - y) : [];
              const margin = Number(p.margin) / 1e6;
              const equity = p.value - p.owed;
              const health = p.owed > 0 ? p.value / p.owed : 0;
              return (
                <li key={p.address.toBase58()} className="pos">
                  <div>
                    <div className="pos-range">
                      {b ? rangeText(b, [idx[0], idx[idx.length - 1]]) : "Range"} at {((margin + Number(p.debt) / 1e6) / margin).toFixed(0)}×
                    </div>
                    <div className="muted small">
                      Worth {usd(p.value)}, loan {usd(p.owed)}, sells at {Math.round(health * 100)}% of loan (limit 110%)
                    </div>
                  </div>
                  <div className="pos-right">
                    <span className={equity >= margin ? "" : "lost"}>{usd(equity)}</span>{" "}
                    <button className="ghost small-btn" onClick={() => closeLeveraged(p)} disabled={busy === "close:" + p.address.toBase58()}>
                      Sell
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <footer className="foot muted small">
        Each range is a leg of a PREDICT pm-AMM group market on Solana devnet. Ranges are cut so each one starts equally likely, then traders move the odds.
        Settlement reads Pyth&apos;s SOL/USD account at the close and posts the price on-chain.
      </footer>
    </main>
  );
}

function buyError(e: unknown) {
  const m = String((e as Error)?.message ?? e);
  if (/User rejected/i.test(m)) return "You cancelled in your wallet. Nothing was bought.";
  if (/0x1777|SlippageExceeded|6007/.test(m)) return "Odds moved while you were confirming. Try again.";
  if (/insufficient/i.test(m)) return "Not enough test USDC or SOL for fees. Use Get test USDC above.";
  return "Buy failed: " + m.slice(0, 160);
}
