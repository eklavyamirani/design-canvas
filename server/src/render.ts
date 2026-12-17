import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { getStroke } from 'perfect-freehand';
import { bounds, isColumn, type BoardElement, type Bounds } from '../../shared/board.ts';

// Pictures of a board for Claude, who reads handwriting from them: shapes,
// sticky notes and freehand strokes, drawn the way Excalidraw draws strokes
// (perfect-freehand with its options). Text is left out: there is no font
// here, and the MCP tools give Claude every typed text as text.

let ready: Promise<void> | null = null;

function init(): Promise<void> {
  ready ??= (async () => {
    const wasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');
    await initWasm(await readFile(wasm));
  })();
  return ready;
}

const color = (c: unknown, fallback: string) => (typeof c === 'string' && /^(#[0-9a-fA-F]{3,8}|[a-z]+)$/.test(c) ? c : fallback);

function med(a: number[], b: number[]): number[] {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

// Excalidraw's getFreeDrawSvgPath (renderer/renderElement), on plain data.
function strokePath(e: BoardElement): string {
  const pts = (e.points ?? []) as number[][];
  const pressures = (e.pressures as number[] | undefined) ?? [];
  const input = e.simulatePressure ? pts : pts.length ? pts.map(([x, y], i) => [x, y, pressures[i] ?? 0.5]) : [[0, 0, 0.5]];
  const outline = getStroke(input, {
    simulatePressure: Boolean(e.simulatePressure),
    size: Number(e.strokeWidth ?? 1) * 4.25,
    thinning: 0.6,
    smoothing: 0.5,
    streamline: 0.5,
    easing: (t: number) => Math.sin((t * Math.PI) / 2),
    last: true,
  });
  if (outline.length === 0) return '';
  const max = outline.length - 1;
  const parts: (string | number[])[] = ['M', outline[0], 'Q'];
  outline.forEach((p, i) => {
    if (i === max) parts.push(p, med(p, outline[0]), 'L', outline[0], 'Z');
    else parts.push(p, med(p, outline[i + 1]));
  });
  return parts.map((p) => (typeof p === 'string' ? p : `${p[0].toFixed(2)},${p[1].toFixed(2)}`)).join(' ');
}

function shape(e: BoardElement): string {
  const stroke = color(e.strokeColor, '#1e1e1e');
  const fill = color(e.backgroundColor, 'none') === 'transparent' ? 'none' : color(e.backgroundColor, 'none');
  const sw = Number(e.strokeWidth ?? 1);
  const t = `translate(${e.x} ${e.y})${e.angle ? ` rotate(${(Number(e.angle) * 180) / Math.PI} ${e.width / 2} ${e.height / 2})` : ''}`;
  const opacity = Number(e.opacity ?? 100) / 100;
  const common = `transform="${t}" opacity="${opacity}"`;
  switch (e.type) {
    case 'rectangle':
      return `<rect ${common} width="${e.width}" height="${e.height}" rx="${e.roundness ? 12 : 0}" fill="${fill}" stroke="${stroke === 'transparent' ? 'none' : stroke}" stroke-width="${sw}"/>`;
    case 'ellipse':
      return `<ellipse ${common} cx="${e.width / 2}" cy="${e.height / 2}" rx="${e.width / 2}" ry="${e.height / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
    case 'diamond': {
      const w = e.width, h = e.height;
      return `<polygon ${common} points="${w / 2},0 ${w},${h / 2} ${w / 2},${h} 0,${h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
    }
    case 'line':
    case 'arrow': {
      const pts = ((e.points ?? []) as number[][]).map(([x, y]) => `${x},${y}`).join(' ');
      return `<polyline transform="translate(${e.x} ${e.y})" points="${pts}" fill="none" stroke="${stroke}" stroke-width="${sw}"/>`;
    }
    case 'freedraw':
      return `<path transform="translate(${e.x} ${e.y})" d="${strokePath(e)}" fill="${stroke}" opacity="${opacity}"/>`;
    case 'frame':
    case 'magicframe':
      return `<rect x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}" rx="8" fill="none" stroke="#999" stroke-dasharray="6 4"/>`;
    case 'image':
      return `<rect x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}" fill="#eee" stroke="#bbb"/>`;
    default:
      return '';
  }
}

export function toSvg(all: readonly BoardElement[], area?: Bounds, maxSide = 1600): { svg: string; width: number; height: number } | null {
  const elements = all.filter((e) => !e.isDeleted && e.type !== 'text');
  const box = area ?? bounds(elements);
  if (!box) return null;
  const pad = 16;
  const w = box.maxX - box.minX + 2 * pad;
  const h = box.maxY - box.minY + 2 * pad;
  // Small areas (one note) are enlarged so handwriting is easy to read.
  const scale = Math.min(maxSide / Math.max(w, h), 3);
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  // Painted in index order, columns first, as Excalidraw does.
  const ordered = [...elements].sort((a, b) => {
    if (isColumn(a) !== isColumn(b)) return isColumn(a) ? -1 : 1;
    return String(a.index ?? '') < String(b.index ?? '') ? -1 : 1;
  });
  const body = ordered.map(shape).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${box.minX - pad} ${box.minY - pad} ${w} ${h}"><rect x="${box.minX - pad}" y="${box.minY - pad}" width="${w}" height="${h}" fill="#ffffff"/>${body}</svg>`;
  return { svg, width, height };
}

export async function toPng(all: readonly BoardElement[], area?: Bounds, maxSide?: number): Promise<Buffer | null> {
  const drawn = toSvg(all, area, maxSide);
  if (!drawn) return null;
  await init();
  const resvg = new Resvg(drawn.svg, { fitTo: { mode: 'width', value: drawn.width } });
  try {
    return Buffer.from(resvg.render().asPng());
  } finally {
    resvg.free();
  }
}
