/* The wheel: hue ring outside (saturation grows outwards), warm-to-cool white disc inside, brightness arc round the top.
   Where a puck sits decides colour or white: on the disc = white (colour temperature by x), on the ring = colour.
   The arc's filled part is 100 one-percent segments, so it can run a gradient through the selection's colours (OKLab).
   Coordinates are relative to the centre. */
import { clamp, colAt, css, hs2rgb, isW, K0, K1, k2rgb, type C, type RGB } from './colour';

const N = 100;
export interface Wheel {
  S: number; R: number; Ri: number; RA: number;
  wrap: HTMLElement; glow: HTMLElement; pucks: HTMLElement; hint: HTMLElement;
  hline: SVGPathElement; slink: SVGPathElement; thumb: SVGCircleElement; bl: SVGTextElement;
  size(S: number): void; draw(): void; invalidate(): void;
  local(e: { clientX: number; clientY: number }): { x: number; y: number };
  colourAt(x: number, y: number): C;
  ptOf(c: C): { x: number; y: number };
  clampPt(x: number, y: number): { x: number; y: number };
  briAt(x: number, y: number): number;
  satR(r: number): number;
  showBri(v: number, cols: RGB[], on: boolean, label: string): void;
  setGlow(rgbs: RGB[], k: number): void;
}

export function makeWheel(wrap: HTMLElement): Wheel {
  wrap.classList.add('wheel', 'arc');
  wrap.innerHTML = `<div class="wglow"></div><canvas></canvas><svg class="wsvg"><path class="track" fill="none" stroke-width="9" stroke-linecap="round"/>
<g class="fillg">${'<path fill="none" stroke-width="9"/>'.repeat(N)}<circle class="cap" r="4.5"/><circle class="cap" r="4.5"/></g><path class="hline"/><path class="slink"/>
<circle class="thumb" r="12" stroke-width="3"/><text class="bl" text-anchor="middle"></text></svg><div class="pucks"></div><div class="whint"></div>`;
  const cv = wrap.querySelector('canvas')!, ctx = cv.getContext('2d')!;
  const segs = [...wrap.querySelectorAll<SVGPathElement>('.fillg path')], caps = [...wrap.querySelectorAll<SVGCircleElement>('.fillg .cap')];
  const q = <T extends Element>(s: string) => wrap.querySelector<T>(s)!;
  let bk = '', glowBg = '';
  const g: Wheel = {
    S: 0, R: 0, Ri: 0, RA: 0, wrap,
    glow: q('.wglow'), pucks: q('.pucks'), hint: q('.whint'),
    hline: q('.hline'), slink: q('.slink'), thumb: q('.thumb'), bl: q('.bl'),
    size(S0) {
      const S = Math.round(S0); g.S = S;
      g.R = S / 2 - 34; g.Ri = g.R * 0.56; g.RA = g.R + 20;
      wrap.style.width = wrap.style.height = S + 'px';
      const d = Math.min(2, devicePixelRatio || 1); cv.width = cv.height = Math.round(S * d); ctx.setTransform(d, 0, 0, d, 0, 0); g.draw();
      q('.track').setAttribute('d', arcD(210, 510));
      segs.forEach((p, i) => p.setAttribute('d', arcD(210 + 3 * i, 210 + 3 * (i + 1) + (i < N - 1 ? 0.5 : 0))));
      g.bl.setAttribute('x', String(S / 2)); g.bl.setAttribute('y', String(S / 2 + g.RA + 6)); bk = '';
    },
    draw() {
      const S = g.S, c = S / 2, R = g.R, Ri = g.Ri; if (!S) return; ctx.clearRect(0, 0, S, S);
      const cs = getComputedStyle(document.documentElement), ground = cs.getPropertyValue('--ground').trim() || '#10141d', line = cs.getPropertyValue('--line').trim();
      for (let a = 0; a < 360; a += 1) {
        const gr = ctx.createRadialGradient(c, c, Ri, c, c, R);
        gr.addColorStop(0, css(hs2rgb(a, 30))); gr.addColorStop(1, css(hs2rgb(a, 100)));
        ctx.beginPath(); ctx.moveTo(c, c); ctx.arc(c, c, R, ((a - 90.6) * Math.PI) / 180, ((a - 89) * Math.PI) / 180); ctx.closePath(); ctx.fillStyle = gr; ctx.fill();
      }
      const lg = ctx.createLinearGradient(c - Ri, 0, c + Ri, 0);
      for (let i = 0; i <= 8; i++) lg.addColorStop(i / 8, css(k2rgb(K0 + ((K1 - K0) * i) / 8)));
      ctx.beginPath(); ctx.arc(c, c, Ri - 3, 0, 7); ctx.fillStyle = lg; ctx.fill();
      ctx.beginPath(); ctx.arc(c, c, Ri - 1.5, 0, 7); ctx.lineWidth = 4; ctx.strokeStyle = ground; ctx.stroke();
      ctx.beginPath(); ctx.arc(c, c, R - 0.5, 0, 7); ctx.lineWidth = 1; ctx.strokeStyle = line; ctx.stroke();
    },
    invalidate() { bk = ''; },
    local(e) { const b = wrap.getBoundingClientRect(); return { x: e.clientX - b.left - g.S / 2, y: e.clientY - b.top - g.S / 2 }; },
    colourAt(x, y) {
      const r = Math.hypot(x, y), R = g.R, Ri = g.Ri;
      if (r >= Ri - 2) return { h: Math.round(((Math.atan2(y, x) * 180) / Math.PI + 90 + 360) % 360), s: Math.round(30 + clamp((r - Ri) / (R - Ri - 4), 0, 1) * 70) };
      const k = Math.round((K0 + clamp((x + Ri - 10) / (2 * (Ri - 10)), 0, 1) * (K1 - K0)) / 50) * 50;
      return { k, y: clamp(y / (Ri - 10), -1, 1) };
    },
    ptOf(c) {
      if (isW(c)) {
        const w = g.Ri - 12, x = clamp((c.k - K0) / (K1 - K0), 0, 1) * 2 * w - w, yy = (c.y ?? 0) * w, m = Math.sqrt(w * w - x * x);
        return { x, y: clamp(yy, -m, m) };
      }
      const a = ((c.h - 90) * Math.PI) / 180, r = g.Ri + clamp((c.s - 30) / 70, 0, 1) * (g.R - g.Ri - 4);
      return { x: r * Math.cos(a), y: r * Math.sin(a) };
    },
    clampPt(x, y) { const rr = Math.hypot(x, y), lim = g.R - 4, k = rr > lim ? lim / rr : 1; return { x: x * k, y: y * k }; },
    briAt(x, y) {
      let rel = ((((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360) - 210 + 360) % 360;
      if (rel > 300) rel = rel > 330 ? 0 : 300;
      return Math.round((rel / 300) * 100);
    },
    satR: (r) => 30 + clamp((r - g.Ri) / (g.R - g.Ri - 4), 0, 1) * 70,
    /* v 0..100; cols: the filled part's stops in selection order (one = solid); on: show the thumb; label under the gap */
    showBri(v0, cols, on, label) {
      const v = Math.round(clamp(v0, 0, 100)); if (!cols.length) cols = [[128, 128, 128]];
      const key = v + '|' + cols.join(';') + '|' + on;
      if (key !== bk) {
        bk = key;
        segs.forEach((p, i) => { if (i >= v) { p.style.display = 'none'; return; } p.style.display = ''; p.setAttribute('stroke', css(colAt(cols, v > 1 ? i / (v - 1) : 0))); });
        const [x0, y0] = pt(210), [x1, y1] = pt(210 + 3 * v);
        caps[0]!.setAttribute('cx', String(x0)); caps[0]!.setAttribute('cy', String(y0)); caps[0]!.setAttribute('fill', css(colAt(cols, 0)));
        caps[1]!.setAttribute('cx', String(x1)); caps[1]!.setAttribute('cy', String(y1)); caps[1]!.setAttribute('fill', css(colAt(cols, 1)));
        caps.forEach((c) => (c.style.display = v > 0 ? '' : 'none'));
        g.thumb.setAttribute('cx', String(x1)); g.thumb.setAttribute('cy', String(y1)); g.thumb.style.opacity = on ? '1' : '0';
      }
      if (g.bl.textContent !== label) g.bl.textContent = label;
    },
    /* soft light behind the wheel: a conic blur of the colours; k 0..1 brightness */
    setGlow(rgbs, k) {
      if (!rgbs.length) { g.glow.style.opacity = '0'; return; }
      const n = rgbs.length, st = rgbs.map((c, i) => `${css(c, 0.9)} ${Math.round((i / n) * 360)}deg ${Math.round(((i + 1) / n) * 360)}deg`).join(',');
      const bg = n === 1 ? css(rgbs[0]!, 0.9) : `conic-gradient(${st})`;
      if (glowBg !== bg) { glowBg = bg; g.glow.style.background = bg; }
      g.glow.style.opacity = (0.22 + 0.5 * k).toFixed(2);
    },
  };
  const pt = (a: number): [number, number] => [g.S / 2 + g.RA * Math.sin((a * Math.PI) / 180), g.S / 2 - g.RA * Math.cos((a * Math.PI) / 180)];
  const arcD = (a0: number, a1: number) => { const [x0, y0] = pt(a0), [x1, y1] = pt(a1); return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${g.RA} ${g.RA} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`; };
  return g;
}
