import type { BarChartSpec } from "@/lib/paper/view";
import { drawText, drawTextUp, GLYPH_H, textWidth } from "./font";
import { encodePng, Raster, type Rgb } from "./png";

/**
 * Renders a single-series bar chart to PNG. The PDF and the Word file embed these same bytes, so
 * the figure is identical in both. One series, so there is no legend; the axis titles name it.
 */

export const CHART_SIZE = { width: 1600, height: 900 } as const;
/** Printed width the PNG is laid out at, in inches (fits a 6.5″ text column). */
export const CHART_PRINT_WIDTH_IN = 6;

const INK: Rgb = [0x19, 0x19, 0x19]; // text primary
const MUTED: Rgb = [0x66, 0x66, 0x66]; // text secondary
const GRID: Rgb = [0xe3, 0xe3, 0xe3];
const AXIS: Rgb = [0x99, 0x99, 0x99];
const BAR: Rgb = [0x25, 0x7d, 0xe0]; // categorical slot 1

/** A "nice" integer tick step giving at most ~6 gridlines. */
export function tickStep(max: number): number {
  if (max <= 6) return 1;
  const raw = max / 6;
  const pow = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow;
  return 10 * pow;
}

export function renderBarChart(spec: BarChartSpec): Raster {
  const { width: W, height: H } = CHART_SIZE;
  const r = new Raster(W, H);
  const tick = 4; // tick-label scale: 20×28 px letters, ~8 pt when printed 6″ wide
  const title = 4;

  const maxV = Math.max(1, ...spec.values);
  const step = tickStep(maxV);
  const top = Math.ceil(maxV / step) * step;

  const yLabelW = textWidth(String(top), tick);
  const left = 40 + GLYPH_H * title + 40 + yLabelW + 24;
  const right = W - 40;
  const plotTop = 40;
  const bottom = H - (40 + GLYPH_H * title + 36 + GLYPH_H * tick + 24);
  const plotH = bottom - plotTop;
  const plotW = right - left;

  // Gridlines and y tick labels.
  for (let v = 0; v <= top; v += step) {
    const y = Math.round(bottom - (v / top) * plotH);
    r.fillRect(left, y - 1, plotW, 2, v === 0 ? AXIS : GRID);
    const label = String(v);
    drawText(r, label, left - 24 - textWidth(label, tick), y - (GLYPH_H * tick) / 2, tick, MUTED);
  }

  // Bars: ~62% of each slot, with rounded data-ends anchored to the baseline.
  const n = spec.values.length;
  const slot = plotW / Math.max(1, n);
  const barW = Math.max(4, Math.min(140, slot * 0.62));
  const radius = Math.min(10, barW / 2);
  const labelW = Math.max(...spec.labels.map((l) => textWidth(l, tick)), 1);
  const every = Math.max(1, Math.ceil((labelW + 32) / slot)); // skip x labels that would collide
  spec.values.forEach((v, i) => {
    const cx = left + slot * (i + 0.5);
    const x = cx - barW / 2;
    const h = (v / top) * plotH;
    if (h > 0) {
      const y = bottom - h;
      const rr = Math.min(radius, h);
      r.fillRect(x, y + rr, barW, h - rr, BAR);
      // Rounded top corners, one row at a time.
      for (let dy = 0; dy < rr; dy++) {
        const inset = rr - Math.sqrt(rr * rr - (rr - dy - 0.5) ** 2);
        r.fillRect(x + inset, y + dy, barW - 2 * inset, 1, BAR);
      }
    }
    if (i % every === 0) {
      const label = spec.labels[i];
      drawText(r, label, cx - textWidth(label, tick) / 2, bottom + 24, tick, MUTED);
    }
  });

  // Axis titles.
  drawText(r, spec.xLabel, left + plotW / 2 - textWidth(spec.xLabel, title) / 2, H - 40 - GLYPH_H * title, title, INK);
  drawTextUp(r, spec.yLabel, 40, plotTop + plotH / 2 + textWidth(spec.yLabel, title) / 2, title, INK);
  return r;
}

const cache = new Map<string, Uint8Array>();

/** PNG bytes for a chart (memoised: the ZIP export renders the same figure for PDF and Word). */
export function renderBarChartPng(spec: BarChartSpec): Uint8Array {
  const key = JSON.stringify(spec);
  let png = cache.get(key);
  if (!png) {
    png = encodePng(renderBarChart(spec), Math.round(CHART_SIZE.width / CHART_PRINT_WIDTH_IN));
    if (cache.size > 50) cache.clear();
    cache.set(key, png);
  }
  return png;
}
