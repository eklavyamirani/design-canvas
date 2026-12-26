import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { getStroke } from 'perfect-freehand';
import { bounds, columnName, isColumn, type BoardElement, type Bounds } from '../../shared/board.ts';
import { textLines } from './text.ts';

// Pictures of a board for Claude, who reads handwriting from them and checks
// how a diagram came out: shapes, connectors, text, sticky notes and freehand
// strokes, drawn the way Excalidraw draws strokes (perfect-freehand with its
// options). All text is in Excalifont (server/scripts/merge-font.py), so
// characters it lacks, such as CJK, are gaps; the MCP tools give Claude every
// typed text as text as well.

let ready: Promise<Uint8Array> | null = null;

function init(): Promise<Uint8Array> {
  ready ??= (async () => {
    const wasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');
    await initWasm(await readFile(wasm));
    return readFile(new URL('../fonts/Excalifont.woff2', import.meta.url));
  })();
  return ready;
}

// Text as XML, without the characters XML can't hold.
function xml(text: string): string {
  return text
    .toWellFormed()
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

function text(e: BoardElement, container: BoardElement | undefined): string {
  const lines = textLines(e, container);
  const fontSize = Number(e.fontSize ?? 20);
  const lineHeight = fontSize * Number(e.lineHeight ?? 1.25);
  const height = lines.length * lineHeight;
  // Text not laid out by an editor yet may have more lines than its height.
  const top = e.verticalAlign === 'middle' ? (e.height - height) / 2 : e.verticalAlign === 'bottom' ? e.height - height : 0;
  const [anchor, x] = e.textAlign === 'center' ? ['middle', e.width / 2] : e.textAlign === 'right' ? ['end', e.width] : ['start', 0];
  // Excalifont's ascent is 0.886 em and its descent 0.374.
  const baseline = (lineHeight - 1.26 * fontSize) / 2 + 0.886 * fontSize;
  const spans = lines
    .map((line, i) => `<text x="${x}" y="${top + i * lineHeight + baseline}" xml:space="preserve">${xml(line)}</text>`)
    .join('');
  // A connector's line stops at its label.
  const gap = container?.type === 'arrow' ? `<rect x="-4" y="${top}" width="${e.width + 8}" height="${height}" fill="#ffffff"/>` : '';
  return `<g transform="${placed(e)}" opacity="${Number(e.opacity ?? 100) / 100}" font-family="Excalifont" font-size="${fontSize}" text-anchor="${anchor}" fill="${color(e.strokeColor, '#1e1e1e')}">${gap}${spans}</g>`;
}

const DASHES: Record<string, (width: number) => string> = {
  dashed: (width) => ` stroke-dasharray="8 ${8 + width}"`,
  dotted: (width) => ` stroke-dasharray="1.5 ${6 + width}"`,
};

function placed(e: BoardElement): string {
  return `translate(${e.x} ${e.y})${e.angle ? ` rotate(${(Number(e.angle) * 180) / Math.PI} ${e.width / 2} ${e.height / 2})` : ''}`;
}

// A line or arrow: straight, or the curve through its points if it is round.
function linear(e: BoardElement, stroke: string, sw: number, dash: string): string {
  const pts = (e.points ?? []) as number[][];
  if (pts.length < 2) return '';
  const curved = Boolean(e.roundness) && !e.elbowed && pts.length > 2;
  // The point each end is drawn from, which its arrowhead points away from.
  let [afterStart, beforeEnd] = [pts[1], pts[pts.length - 2]];
  let d = `M ${pts[0]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const [p0, p1, p2, p3] = [pts[i - 1] ?? pts[i], pts[i], pts[i + 1], pts[i + 2] ?? pts[i + 1]];
    if (!curved) {
      d += ` L ${p2}`;
      continue;
    }
    // Catmull-Rom, as rough.js draws curves.
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    d += ` C ${c1} ${c2} ${p2}`;
    if (i === 0) afterStart = c1;
    if (i === pts.length - 2) beforeEnd = c2;
  }
  const head = (kind: unknown, tip: number[], from: number[], segment: number) => {
    if (!kind) return '';
    const direction = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
    const size = Math.min(kind === 'arrow' ? 25 : 15, segment / 2);
    const [a, b] = [-1, 1].map((side) => {
      const angle = direction + Math.PI + (side * 20 * Math.PI) / 180;
      return [tip[0] + size * Math.cos(angle), tip[1] + size * Math.sin(angle)];
    });
    return `<path d="M ${a} L ${tip} L ${b}${kind === 'arrow' ? '' : ' Z'}" fill="${kind === 'arrow' ? 'none' : stroke}"/>`;
  };
  const span = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const end = pts.length - 1;
  const fill = e.type === 'line' && span(pts[0], pts[end]) < 1 ? color(e.backgroundColor, 'none').replace('transparent', 'none') : 'none';
  const heads =
    e.type === 'arrow'
      ? head(e.startArrowhead, pts[0], afterStart, span(pts[0], pts[1])) +
        head(e.endArrowhead === undefined ? 'arrow' : e.endArrowhead, pts[end], beforeEnd, span(pts[end], pts[end - 1]))
      : '';
  return `<g transform="translate(${e.x} ${e.y})" opacity="${Number(e.opacity ?? 100) / 100}" stroke="${stroke}" stroke-width="${sw}"><path d="${d}" fill="${fill}"${dash}/>${heads}</g>`;
}

function shape(e: BoardElement, container: BoardElement | undefined): string {
  const stroke = color(e.strokeColor, '#1e1e1e');
  const fill = color(e.backgroundColor, 'none') === 'transparent' ? 'none' : color(e.backgroundColor, 'none');
  const sw = Number(e.strokeWidth ?? 1);
  const opacity = Number(e.opacity ?? 100) / 100;
  const dash = DASHES[String(e.strokeStyle)]?.(sw) ?? '';
  const common = `transform="${placed(e)}" opacity="${opacity}"${dash}`;
  switch (e.type) {
    case 'text':
      return text(e, container);
    case 'rectangle':
      return `<rect ${common} width="${e.width}" height="${e.height}" rx="${e.roundness ? 12 : 0}" fill="${fill}" stroke="${stroke === 'transparent' ? 'none' : stroke}" stroke-width="${sw}"/>`;
    case 'ellipse':
      return `<ellipse ${common} cx="${e.width / 2}" cy="${e.height / 2}" rx="${e.width / 2}" ry="${e.height / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
    case 'diamond': {
      const w = e.width, h = e.height;
      return `<polygon ${common} points="${w / 2},0 ${w},${h / 2} ${w / 2},${h} 0,${h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"/>`;
    }
    case 'line':
    case 'arrow':
      return linear(e, stroke, sw, dash);
    case 'freedraw':
      return `<path transform="translate(${e.x} ${e.y})" d="${strokePath(e)}" fill="${stroke}" opacity="${opacity}"/>`;
    case 'frame':
    case 'magicframe':
      return `<rect x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}" rx="8" fill="none" stroke="#999" stroke-dasharray="6 4"/><text x="${e.x}" y="${e.y - 7}" font-family="Excalifont" font-size="14" fill="#777">${xml(columnName(e))}</text>`;
    case 'image':
      return `<rect x="${e.x}" y="${e.y}" width="${e.width}" height="${e.height}" fill="#eee" stroke="#bbb"/>`;
    default:
      return '';
  }
}

export function toSvg(all: readonly BoardElement[], area?: Bounds, maxSide = 1600): { svg: string; width: number; height: number } | null {
  const elements = all.filter((e) => !e.isDeleted);
  const byId = new Map(elements.map((e) => [e.id, e]));
  const box = area ?? bounds(elements);
  if (!box) return null;
  // Room for a column's name above it.
  const pad = 28;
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
  const body = ordered.map((e) => shape(e, byId.get(String(e.containerId)))).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${box.minX - pad} ${box.minY - pad} ${w} ${h}"><rect x="${box.minX - pad}" y="${box.minY - pad}" width="${w}" height="${h}" fill="#ffffff"/>${body}</svg>`;
  return { svg, width, height };
}

export async function toPng(all: readonly BoardElement[], area?: Bounds, maxSide?: number): Promise<Buffer | null> {
  const drawn = toSvg(all, area, maxSide);
  if (!drawn) return null;
  const font = await init();
  const resvg = new Resvg(drawn.svg, {
    fitTo: { mode: 'width', value: drawn.width },
    font: { fontBuffers: [font], defaultFontFamily: 'Excalifont' },
  });
  try {
    return Buffer.from(resvg.render().asPng());
  } finally {
    resvg.free();
  }
}
