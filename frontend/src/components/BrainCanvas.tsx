import { useEffect, useRef } from 'react';

/*
 * Meridian — expanding connectome
 *
 * No brain silhouette. A radial network blooms from the centre:
 * concentric rings of nodes wired with a randomized neighbour graph,
 * revealing outward as a wave. Colour carries the energy.
 *
 * Canvas2D, DPR-aware, respects prefers-reduced-motion.
 */

const PALETTE = [
  '#2547D6', // meridian cobalt
  '#E66A2C', // burnt orange
  '#D4A516', // golden
  '#12A87A', // emerald
  '#7C5CFF', // violet
  '#E93A6F', // coral rose
] as const;

const GROW_DURATION = 3.0; // seconds to bloom to full radius
const FADE_BAND_FACTOR = 0.11; // wavefront soft edge as fraction of maxR

const NEIGHBORS_K = 3;
const NEIGHBOR_KEEP_PROB = 0.58;
const RANDOM_LONG = 18;

const TAU = Math.PI * 2;

function clamp01(x: number) { return x < 0 ? 0 : x > 1 ? 1 : x; }
function easeOutCubic(t: number) { const c = 1 - t; return 1 - c * c * c; }

function hexToRgb(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function hexToRgba(hex: string, a: number) {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
}
function blendHex(a: string, b: string) {
  const ca = hexToRgb(a); const cb = hexToRgb(b);
  const r = Math.round((ca.r + cb.r) / 2);
  const g = Math.round((ca.g + cb.g) / 2);
  const bv = Math.round((ca.b + cb.b) / 2);
  return `rgb(${r},${g},${bv})`;
}

type Node = {
  baseX: number; baseY: number;
  dist: number; angle: number;
  color: string;
  phase: number;
  driftAmp: number;
};

type Edge = {
  a: number; b: number;
  maxDist: number;
  avgColor: string;
};

type Network = { nodes: Node[]; edges: Edge[]; maxR: number };

const RING_CONFIG: { r: number; count: number; jitter: number }[] = [
  { r: 0.00, count: 1,  jitter: 0.00 },
  { r: 0.16, count: 8,  jitter: 0.035 },
  { r: 0.31, count: 14, jitter: 0.045 },
  { r: 0.49, count: 22, jitter: 0.060 },
  { r: 0.69, count: 32, jitter: 0.070 },
  { r: 0.90, count: 40, jitter: 0.075 },
];

function buildNetwork(maxR: number): Network {
  const nodes: Node[] = [];

  for (let ringIdx = 0; ringIdx < RING_CONFIG.length; ringIdx++) {
    const cfg = RING_CONFIG[ringIdx];
    for (let i = 0; i < cfg.count; i++) {
      let angle: number;
      let rf: number;
      if (cfg.r === 0) {
        angle = 0;
        rf = 0;
      } else {
        const base = (i / cfg.count) * TAU;
        // angular jitter keeps rings from feeling mechanical
        angle = base + (Math.random() - 0.5) * 0.42;
        const j = (Math.random() - 0.5) * cfg.jitter * 2;
        rf = clamp01(cfg.r + j + (Math.random() - 0.5) * 0.015);
      }
      const x = Math.cos(angle) * rf * maxR;
      const y = Math.sin(angle) * rf * maxR;
      // colour: random from palette gives best intermix; alternate bias by ring to avoid clusters
      const palettePick = PALETTE[Math.floor(Math.random() * PALETTE.length)];
      nodes.push({
        baseX: x, baseY: y,
        dist: Math.hypot(x, y),
        angle,
        color: palettePick,
        phase: Math.random() * TAU * 1.7,
        driftAmp: 0.65 + Math.random() * 1.35,
      });
    }
  }

  // a handful of scattered fillers break the ring perfection
  const scatter = 12;
  for (let s = 0; s < scatter; s++) {
    const angle = Math.random() * TAU;
    const r = Math.sqrt(Math.random()) * 0.96 * maxR;
    const x = Math.cos(angle) * r;
    const y = Math.sin(angle) * r;
    // avoid crowding the very centre
    if (r < maxR * 0.07) continue;
    nodes.push({
      baseX: x, baseY: y,
      dist: r, angle,
      color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
      phase: Math.random() * TAU * 1.7,
      driftAmp: 0.6 + Math.random() * 1.1,
    });
  }

  // keep a stable spatial order for layering (inside drawn first is fine, but wave uses distance)
  // no sort needed — distance threshold handles reveal

  // ── randomized neighbour graph ──
  const n = nodes.length;
  const edgeKeys = new Set<string>();
  const edges: Edge[] = [];
  const add = (a: number, b: number) => {
    if (a === b) return;
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    const maxDist = Math.max(nodes[a].dist, nodes[b].dist);
    const avgColor = blendHex(nodes[a].color, nodes[b].color);
    edges.push({ a, b, maxDist, avgColor });
  };

  for (let i = 0; i < n; i++) {
    const ranked: [number, number][] = [];
    for (let j = 0; j < n; j++) if (j !== i) {
      const dx = nodes[i].baseX - nodes[j].baseX;
      const dy = nodes[i].baseY - nodes[j].baseY;
      ranked.push([j, dx * dx + dy * dy]);
    }
    ranked.sort((p, q) => p[1] - q[1]);
    if (ranked.length > 0) add(i, ranked[0][0]);
    for (let k = 1; k < NEIGHBORS_K && k < ranked.length; k++) {
      if (Math.random() < NEIGHBOR_KEEP_PROB) add(i, ranked[k][0]);
    }
  }

  for (let r = 0; r < RANDOM_LONG; r++) {
    const i = Math.floor(Math.random() * n);
    const ranked: [number, number][] = [];
    for (let j = 0; j < n; j++) if (j !== i) {
      const dx = nodes[i].baseX - nodes[j].baseX;
      const dy = nodes[i].baseY - nodes[j].baseY;
      ranked.push([j, dx * dx + dy * dy]);
    }
    ranked.sort((p, q) => p[1] - q[1]);
    const bandStart = Math.floor(n * 0.18);
    const bandEnd = Math.floor(n * 0.46);
    const pick = bandStart + Math.floor(Math.random() * Math.max(1, bandEnd - bandStart));
    const target = ranked[pick]?.[0];
    if (target !== undefined) add(i, target);
  }

  // sort edges by radius so early wave draws fewer checks (not required but tidy)
  edges.sort((a, b) => a.maxDist - b.maxDist);

  return { nodes, edges, maxR };
}

export function BrainCanvas({ className = '' }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const parent = canvas.parentElement as HTMLElement | null;
    if (!parent) return;

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let disposed = false;
    let raf = 0;
    let network: Network | null = null;

    const setup = () => {
      const w = parent.clientWidth || window.innerWidth;
      const h = parent.clientHeight || window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const maxR = Math.min(w, h) * 0.42;
      // cap prevents giant bloated graph on ultrawide large screens
      const cappedR = Math.min(maxR, 560);
      network = buildNetwork(cappedR);

      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      // reset transform then scale for DPR
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // crisp lines
      ctx.imageSmoothingEnabled = true;

      const fadeBand = cappedR * FADE_BAND_FACTOR;

      const drawFrame = (elapsedSec: number) => {
        if (!network) return;
        const { nodes, edges } = network;
        const prog = clamp01(elapsedSec / GROW_DURATION);
        const eased = easeOutCubic(prog);
        const currentR = eased * cappedR;

        ctx.clearRect(0, 0, w, h);
        ctx.save();
        ctx.translate(w / 2, h / 2);

        // faint breath rotation + scale — keeps the bloom alive without pendulum
        const breath = 1 + Math.sin(elapsedSec * 0.32) * 0.011;
        const rot = elapsedSec * 0.018;
        ctx.rotate(rot);
        ctx.scale(breath, breath);

        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // ── ripples from centre (start shortly after bloom begins) ──
        if (elapsedSec > 0.9) {
          const ripplePeriod = 2.8;
          const rippleCount = 2;
          for (let rIdx = 0; rIdx < rippleCount; rIdx++) {
            const offset = rIdx * (ripplePeriod / rippleCount);
            const local = (elapsedSec - 0.9 - offset) % ripplePeriod;
            const t = local / ripplePeriod;
            if (t < 0 || t > 1) continue;
            const radius = t * cappedR * 0.985;
            if (radius > currentR + fadeBand * 0.5) continue;
            const alphaNearFront = radius > currentR - fadeBand && radius <= currentR
              ? (1 - (currentR - radius) / fadeBand) * 0.5 + 0.5
              : 1;
            const a = (1 - t) * 0.13 * alphaNearFront;
            if (a < 0.006) continue;
            ctx.globalAlpha = a;
            ctx.strokeStyle = hexToRgba(PALETTE[0], 1);
            // paper-ink ripple reads on light; on dark we tint lighter — use cobalt at very low alpha both work
            ctx.lineWidth = 1 + (1 - t) * 1.1;
            ctx.beginPath();
            ctx.arc(0, 0, radius, 0, TAU);
            ctx.stroke();
          }
        }

        // ── edges (halo + core) ──
        for (const e of edges) {
          if (e.maxDist > currentR + fadeBand) continue;
          const frontAlpha = e.maxDist > currentR
            ? clamp01(1 - (e.maxDist - currentR) / fadeBand)
            : 1;
          if (frontAlpha <= 0.01) continue;

          const na = nodes[e.a];
          const nb = nodes[e.b];
          const dxA = Math.sin(elapsedSec * 0.55 + na.phase) * na.driftAmp;
          const dyA = Math.cos(elapsedSec * 0.42 + na.phase * 1.17) * na.driftAmp * 0.62;
          const dxB = Math.sin(elapsedSec * 0.48 + nb.phase) * nb.driftAmp;
          const dyB = Math.cos(elapsedSec * 0.38 + nb.phase * 0.9) * nb.driftAmp * 0.58;
          const x1 = na.baseX + dxA; const y1 = na.baseY + dyA;
          const x2 = nb.baseX + dxB; const y2 = nb.baseY + dyB;

          // halo — wide, very translucent
          ctx.globalAlpha = frontAlpha * 0.085;
          ctx.strokeStyle = e.avgColor;
          ctx.lineWidth = 3.1;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          // core — crisp, coloured
          ctx.globalAlpha = frontAlpha * 0.42;
          ctx.strokeStyle = e.avgColor;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
        }

        // ── nodes ──
        for (const nd of nodes) {
          if (nd.dist > currentR + fadeBand) continue;
          const frontAlpha = nd.dist > currentR
            ? clamp01(1 - (nd.dist - currentR) / fadeBand)
            : 1;
          if (frontAlpha <= 0.01) continue;

          const emergence = frontAlpha < 1 ? 0.55 + frontAlpha * 0.45 : 1;
          const pulse = 1 + Math.sin(elapsedSec * 0.95 + nd.phase) * 0.055 * frontAlpha;
          const s = emergence * pulse;

          const dx = Math.sin(elapsedSec * 0.62 + nd.phase) * nd.driftAmp;
          const dy = Math.cos(elapsedSec * 0.51 + nd.phase * 1.22) * nd.driftAmp * 0.60;
          const cx = nd.baseX + dx;
          const cy = nd.baseY + dy;

          const rCore = 3.15 * s;
          const rHalo = 10.5 * s;

          // outer halo — radial gradient for feathered glow
          ctx.globalAlpha = 1;
          const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rHalo);
          grad.addColorStop(0, hexToRgba(nd.color, 0.26 * frontAlpha));
          grad.addColorStop(0.42, hexToRgba(nd.color, 0.10 * frontAlpha));
          grad.addColorStop(1, hexToRgba(nd.color, 0));
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(cx, cy, rHalo, 0, TAU);
          ctx.fill();

          // core dot — slightly desaturated centre so colour reads from halo, not flat disk
          ctx.globalAlpha = frontAlpha * 0.98;
          ctx.fillStyle = nd.color;
          ctx.beginPath();
          ctx.arc(cx, cy, rCore, 0, TAU);
          ctx.fill();

          // specular highlight — tiny warm-white off-centre
          ctx.globalAlpha = frontAlpha * 0.52;
          ctx.fillStyle = '#FFF7E8';
          ctx.beginPath();
          ctx.arc(cx - rCore * 0.28, cy - rCore * 0.32, rCore * 0.30, 0, TAU);
          ctx.fill();
        }

        ctx.restore();
      };

      if (reduced) {
        // static, fully bloomed, no loop
        drawFrame(GROW_DURATION + 0.5);
        return () => {};
      }

      const t0 = performance.now();
      const tick = (now: number) => {
        if (disposed) return;
        const elapsed = (now - t0) / 1000;
        drawFrame(elapsed);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);

      return () => cancelAnimationFrame(raf);
    };

    let cancelLoop: (() => void) | void = setup();

    const ro = new ResizeObserver(() => {
      if (disposed) return;
      cancelAnimationFrame(raf);
      if (typeof cancelLoop === 'function') cancelLoop();
      cancelLoop = setup();
    });
    ro.observe(parent);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      if (typeof cancelLoop === 'function') cancelLoop();
    };
  }, []);

  return (
    <canvas
      ref={ref}
      className={`brain-canvas${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    />
  );
}

export default BrainCanvas;
