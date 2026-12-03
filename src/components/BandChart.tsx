"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Bin } from "@/lib/bands";

type Props = {
  bins: Bin[];
  probs: number[]; // normalised probabilities, same order as bins
  history: { t: number; p: number }[]; // seconds, price
  livePrice: number | null;
  endTs: number;
  selection: [number, number] | null;
  onSelect: (s: [number, number]) => void;
  winningLeg: number | null;
  holdings?: Set<number>;
};

const SPLIT = 0.6; // share of width for the price line, rest for the bins
const PAD = { t: 14, b: 26, l: 8, r: 52 };

export function BandChart({ bins, probs, history, livePrice, endTs, selection, onSelect, winningLeg, holdings }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  // Draw at the container's real pixel width so labels stay legible on phones.
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = svgRef.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(300, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 520 ? 360 : 420;
  const [anchor, setAnchor] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);

  const geo = useMemo(() => {
    const edges = bins.slice(1).map((b) => b.lo as number);
    const first = edges[0];
    const last = edges[edges.length - 1];
    const span = last - first;
    const hp = history.map((h) => h.p);
    let lo = Math.min(first - span * 0.35, ...hp);
    let hi = Math.max(last + span * 0.35, ...hp);
    if (livePrice) {
      lo = Math.min(lo, livePrice);
      hi = Math.max(hi, livePrice);
    }
    const pad = (hi - lo) * 0.04;
    lo -= pad;
    hi += pad;
    const y = (p: number) => PAD.t + (1 - (p - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
    const t0 = history.length ? history[0].t : endTs - 3600;
    const xSplit = PAD.l + (W - PAD.l - PAD.r) * SPLIT;
    const x = (t: number) => PAD.l + ((t - t0) / Math.max(endTs - t0, 1)) * (xSplit - PAD.l);
    const binTop = (b: Bin) => (b.hi == null ? PAD.t : y(b.hi));
    const binBot = (b: Bin) => (b.lo == null ? H - PAD.b : y(b.lo));
    return { y, x, xSplit, binTop, binBot, lo, hi };
  }, [bins, history, livePrice, endTs, W, H]);

  const maxP = Math.max(...probs, 0.0001);
  const barMax = W - PAD.r - geo.xSplit - 46; // leave room for the % label before the price axis

  const path = history.length
    ? "M" + history.map((h) => `${geo.x(h.t).toFixed(1)},${geo.y(h.p).toFixed(1)}`).join("L")
    : "";

  const binAt = (clientY: number) => {
    const svg = svgRef.current;
    if (!svg) return null;
    const r = svg.getBoundingClientRect();
    const yy = ((clientY - r.top) / r.height) * H;
    for (const b of bins) if (yy >= geo.binTop(b) && yy <= geo.binBot(b)) return b.index;
    return yy < H / 2 ? bins[bins.length - 1].index : 0;
  };

  const sel = selection ?? [-1, -1];
  const selTop = selection ? geo.binTop(bins[sel[1]]) : 0;
  const selBot = selection ? geo.binBot(bins[sel[0]]) : 0;
  const now = Date.now() / 1000;
  const liveX = geo.x(Math.min(now, endTs));

  // Axis ticks at bin edges (they are the prices that matter).
  const edgeTicks = bins.slice(1).map((b) => b.lo as number);

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${W} ${H}`}
      className="band-chart"
      role="application"
      aria-label="Price chart with ranges. Drag across the bars to choose a range."
      onPointerDown={(e) => {
        if (winningLeg != null) return;
        const i = binAt(e.clientY);
        if (i == null) return;
        (e.target as Element).setPointerCapture?.(e.pointerId);
        setAnchor(i);
        onSelect([i, i]);
      }}
      onPointerMove={(e) => {
        const i = binAt(e.clientY);
        setHover(i);
        if (anchor == null || i == null) return;
        onSelect([Math.min(anchor, i), Math.max(anchor, i)]);
      }}
      onPointerUp={() => setAnchor(null)}
      onPointerLeave={() => setHover(null)}
    >
      {/* bins: alternating faint stripes across the full width so ranges read as rows */}
      {bins.map((b) => {
        const top = geo.binTop(b);
        const bot = geo.binBot(b);
        const inSel = selection && b.index >= sel[0] && b.index <= sel[1];
        const won = winningLeg === b.index;
        const len = (probs[b.index] / maxP) * barMax;
        return (
          <g key={b.index}>
            <rect x={PAD.l} y={top} width={W - PAD.l - PAD.r} height={Math.max(bot - top, 0)} className={b.index % 2 ? "stripe-a" : "stripe-b"} />
            <rect
              x={geo.xSplit + 4}
              y={top + 2}
              width={Math.max(len, 2)}
              height={Math.max(bot - top - 4, 1)}
              rx={3}
              className={won ? "bar bar-won" : inSel ? "bar bar-sel" : hover === b.index ? "bar bar-hover" : "bar"}
            />
            {bot - top > 16 && (
              <text x={geo.xSplit + 10 + Math.max(len, 2)} y={(top + bot) / 2 + 4} className={inSel || won ? "bar-pct bar-pct-on" : "bar-pct"}>
                {Math.round(probs[b.index] * 100)}%
              </text>
            )}
            {holdings?.has(b.index) && <circle cx={geo.xSplit - 6} cy={(top + bot) / 2} r={3.5} className="held-dot" />}
          </g>
        );
      })}

      {/* the band: the one bright thing on the page */}
      {selection && winningLeg == null && (
        <g className="band">
          <rect x={PAD.l} y={selTop} width={W - PAD.l - PAD.r} height={selBot - selTop} className="band-fill" />
          <line x1={PAD.l} x2={W - PAD.r} y1={selTop} y2={selTop} className="band-edge" />
          <line x1={PAD.l} x2={W - PAD.r} y1={selBot} y2={selBot} className="band-edge" />
        </g>
      )}

      {/* close line */}
      <line x1={geo.xSplit} x2={geo.xSplit} y1={PAD.t} y2={H - PAD.b} className="close-line" />
      <text x={geo.xSplit - 6} y={H - 8} textAnchor="end" className="axis">
        close
      </text>

      {/* price line + live dot */}
      <path d={path} className="price-line" fill="none" />
      {livePrice != null && now < endTs && (
        <>
          <line x1={liveX} x2={geo.xSplit} y1={geo.y(livePrice)} y2={geo.y(livePrice)} className="live-guide" />
          <circle cx={liveX} cy={geo.y(livePrice)} r={4.5} className="live-dot" />
        </>
      )}

      {/* right axis: bin edges */}
      {edgeTicks.map((p, i) => (
        <text key={i} x={W - PAD.r + 6} y={geo.y(p) + 4} className="axis">
          {p.toFixed(2)}
        </text>
      ))}
    </svg>
  );
}
