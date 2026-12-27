import dagre from '@dagrejs/dagre';
import { generateKeyBetween } from 'fractional-indexing';
import {
  bounds,
  boundTo,
  columnName,
  isColumn,
  isConnector,
  isShape,
  isSticky,
  LINE_COLORS,
  STICKY,
  STICKY_COLORS,
  type BoardElement,
  type LineColor,
  type StickyColor,
} from '../../shared/board.ts';
import type { SyncedElement } from '../../shared/protocol.ts';
import { base, BoardError, edited, live, newId, topIndices } from './board.ts';
import { attachPoint, center, crosses, edgePoint, focusOf, GAP, outline, type Point } from './geometry.ts';
import { maxTextWidth, textWidth, wrap } from './text.ts';

// Diagrams (shared/board.ts has the model): drawing them from nodes and
// edges, changing them, and keeping connectors attached to what they join.
// Editors move a shape's arrows only for their own edits, so an edit made
// here must bring the arrows along itself (withConnectors).

export type ShapeType = 'rectangle' | 'ellipse' | 'diamond' | 'text';
export type Fill = StickyColor | 'none' | `#${string}`;
export type Stroke = LineColor | `#${string}`;
export type LineStyle = 'solid' | 'dashed' | 'dotted';
export type ArrowEnds = 'end' | 'start' | 'both' | 'none';

export type NodeInput = {
  key: string;
  text?: string;
  shape?: ShapeType;
  color?: Fill;
  group?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
};
export type EdgeInput = { from: string; to: string; text?: string; color?: Stroke; style?: LineStyle; arrow?: ArrowEnds; via?: Point[] };
export type ChangeInput = {
  id: string;
  text?: string;
  shape?: Exclude<ShapeType, 'text'>;
  color?: Fill | Stroke;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  style?: LineStyle;
  arrow?: ArrowEnds;
  via?: Point[];
};

export const FONT_SIZE = 20;
const LABEL_FONT_SIZE = 16;
const GROUP_PADDING = 30;
// Text wider than this is wrapped, unless a node's width is given.
const WRAP_AT = { rectangle: 220, ellipse: 180, diamond: 150, text: 480 };
const MIN_SIZE = { rectangle: [120, 60], ellipse: [120, 70], diamond: [120, 80], text: [0, 0] };

// Colors by name: pastel for fills, darker for lines. Hex as it is.
export function fill(color: string): string {
  if (color === 'none') return 'transparent';
  const value = color.startsWith('#') ? color : STICKY_COLORS[color as StickyColor];
  if (!value) throw new BoardError(`"${color}" is not a fill color: use none, ${Object.keys(STICKY_COLORS).join(', ')} or #rrggbb.`);
  return value;
}
export function stroke(color: string): string {
  const value = color.startsWith('#') ? color : LINE_COLORS[color as LineColor];
  if (!value) throw new BoardError(`"${color}" is not a line color: use ${Object.keys(LINE_COLORS).join(', ')} or #rrggbb.`);
  return value;
}

// The scene with the edits made so far. An element's version goes up once,
// however often it is changed.
export class Draft {
  readonly elements: Map<string, BoardElement>;
  private changes = new Set<string>();
  private lastIndex: string | null = null;

  constructor(elements: readonly SyncedElement[], changed: readonly BoardElement[] = []) {
    this.elements = new Map((elements as unknown as BoardElement[]).map((e) => [e.id, e]));
    for (const e of changed) this.add(e);
  }
  get(id: string | null | undefined): BoardElement | undefined {
    const e = id ? this.elements.get(id) : undefined;
    return e?.isDeleted ? undefined : e;
  }
  get live(): BoardElement[] {
    return [...this.elements.values()].filter((e) => !e.isDeleted);
  }
  add(element: BoardElement): BoardElement {
    this.elements.set(element.id, element);
    this.changes.add(element.id);
    return element;
  }
  set(id: string, fields: Partial<BoardElement>): BoardElement {
    const current = this.elements.get(id)!;
    return this.add(this.changes.has(id) ? { ...current, ...fields } : edited(current, fields));
  }
  // An index above everything, so what is drawn later is on top.
  nextIndex(): string {
    this.lastIndex = this.lastIndex
      ? generateKeyBetween(this.lastIndex, null)
      : topIndices([...this.elements.values()] as unknown as SyncedElement[], 1)[0];
    return this.lastIndex;
  }
  get changed(): BoardElement[] {
    return [...this.changes].map((id) => this.elements.get(id)!);
  }
}

const labelOf = (draft: Draft, id: string) => draft.live.find((e) => e.type === 'text' && e.containerId === id);

export function textSize(lines: string[], fontSize: number) {
  return {
    width: Math.ceil(Math.max(...lines.map((l) => textWidth(l, fontSize)))),
    height: Math.ceil(lines.length * fontSize * STICKY.lineHeight),
  };
}

// How large a shape must be for its text: as wide as asked, or as the
// wrapped text needs; at least as tall as the text.
function fit(type: ShapeType, text: string, width?: number, height?: number) {
  const lines = wrap(text, FONT_SIZE, width && type !== 'text' ? Math.max(maxTextWidth({ type, width }, FONT_SIZE), FONT_SIZE) : WRAP_AT[type]);
  const size = text ? textSize(lines, FONT_SIZE) : { width: 0, height: 0 };
  // Around the text: Excalidraw's own padding (maxTextWidth), and some air.
  const needs = {
    rectangle: [size.width + 34, size.height + 24],
    ellipse: [(size.width + 10) * Math.SQRT2 + 10, (size.height + 10) * Math.SQRT2],
    diamond: [(size.width + 10) * 2 + 16, (size.height + 10) * 2],
    text: [size.width, size.height],
  }[type];
  const [minWidth, minHeight] = MIN_SIZE[type];
  return {
    width: type === 'text' ? size.width : (width ?? Math.ceil(Math.max(minWidth, needs[0]))),
    height: type === 'text' ? size.height : Math.ceil(Math.max(height ?? minHeight, needs[1])),
  };
}

export const TEXT_FIELDS = {
  fontFamily: STICKY.fontFamily,
  lineHeight: STICKY.lineHeight,
  autoResize: true,
  customData: { layout: true, by: 'claude' },
};

// The label of a shape or arrow, centered on a point.
export function setLabel(draft: Draft, containerId: string, text: string, at: Point): void {
  const container = draft.get(containerId)!;
  const existing = labelOf(draft, containerId);
  if (!text) {
    if (!existing) return;
    draft.set(existing.id, { isDeleted: true });
    draft.set(containerId, { boundElements: (container.boundElements ?? []).filter((b) => b.id !== existing.id) });
    return;
  }
  const fontSize = Number(existing?.fontSize ?? (container.type === 'arrow' ? LABEL_FONT_SIZE : FONT_SIZE));
  const lines = wrap(text, fontSize, maxTextWidth(container, fontSize));
  const { width, height } = textSize(lines, fontSize);
  const fields = {
    x: at.x - width / 2,
    y: at.y - height / 2,
    width,
    height,
    text: lines.join('\n'),
    originalText: text,
    textAlign: 'center',
    verticalAlign: 'middle',
  };
  if (existing) {
    draft.set(existing.id, { ...fields, customData: { ...(existing.customData ?? {}), layout: true } });
    return;
  }
  const label = draft.add(
    base('text', {
      ...fields,
      ...TEXT_FIELDS,
      fontSize,
      containerId,
      groupIds: [...(container.groupIds ?? [])],
      frameId: container.frameId ?? null,
      index: draft.nextIndex(),
    }),
  );
  draft.set(containerId, { boundElements: [...(container.boundElements ?? []), { type: 'text', id: label.id }] });
}

// --- Connectors -----------------------------------------------------------

// The points an arrow passes between its shapes when nothing says otherwise:
// none, but a loop for a shape joined to itself, and a bow, to one side and
// then the other, for each further arrow between the same two shapes.
function defaultBends(draft: Draft, arrow: BoardElement, from: BoardElement, to: BoardElement): Point[] {
  const [a, b] = [center(from), center(to)];
  const pair = [from.id, to.id].sort().join();
  const before = draft.live.filter(
    (e) =>
      isConnector(e) &&
      e.id !== arrow.id &&
      [boundTo(e, 'start'), boundTo(e, 'end')].sort().join() === pair &&
      String(e.index ?? '') < String(arrow.index ?? ''),
  ).length;
  if (from.id === to.id) {
    const x = from.x + from.width + 45 + before * 25;
    return [{ x, y: from.y }, { x, y: from.y + from.height }];
  }
  if (before === 0) return [];
  const distance = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  // The same side whichever way the arrow points.
  const side = (before % 2 === 1 ? 1 : -1) * (from.id < to.id ? 1 : -1);
  const offset = side * Math.ceil(before / 2) * 45;
  return [{ x: (a.x + b.x) / 2 - ((b.y - a.y) / distance) * offset, y: (a.y + b.y) / 2 + ((b.x - a.x) / distance) * offset }];
}

// Where Excalidraw puts an arrow's label: its middle point, or the middle of
// its middle segment.
function labelPoint(points: Point[], curved: boolean): Point {
  const n = points.length;
  if (n % 2 === 1) return points[(n - 1) / 2];
  const [p, q] = [points[n / 2 - 1], points[n / 2]];
  const [before, after] = [points[n / 2 - 2] ?? p, points[n / 2 + 1] ?? q];
  const mid = (k: 'x' | 'y') => (curved ? (9 * (p[k] + q[k]) - before[k] - after[k]) / 16 : (p[k] + q[k]) / 2);
  return { x: mid('x'), y: mid('y') };
}

const pointsOf = (arrow: BoardElement): Point[] => (arrow.points ?? []).map(([x, y]) => ({ x: arrow.x + x, y: arrow.y + y }));

// An arrow's bindings, aimed where its points run (focusOf).
export function aimed(arrow: BoardElement, points: Point[], shapeOf: (id: string) => BoardElement | undefined): Partial<BoardElement> {
  // An elbow arrow is held by a fixed point on the shape instead.
  if (arrow.elbowed || points.length < 2) return {};
  const aim = (end: 'start' | 'end', next: Point, tip: Point) => {
    const id = boundTo(arrow, end);
    const shape = id ? shapeOf(id) : undefined;
    // With no gap at all, Excalidraw draws the tip inside the shape.
    const gap = Number((arrow[`${end}Binding`] as { gap?: unknown } | null)?.gap);
    return shape ? { elementId: shape.id, focus: focusOf(shape, next, tip), gap: gap >= 1 ? gap : 1 } : null;
  };
  return { startBinding: aim('start', points[1], points[0]), endBinding: aim('end', points.at(-2)!, points.at(-1)!) };
}

function setPoints(draft: Draft, id: string, points: Point[]): void {
  const [origin] = points;
  const relative = points.map((p) => [p.x - origin.x, p.y - origin.y]);
  const span = (i: number) => Math.max(...relative.map((p) => p[i])) - Math.min(...relative.map((p) => p[i]));
  const arrow = draft.set(id, {
    x: origin.x,
    y: origin.y,
    points: relative,
    width: span(0),
    height: span(1),
    ...aimed(draft.get(id)!, points, (shape) => draft.get(shape)),
  });
  const label = labelOf(draft, id);
  if (!label) return;
  const at = labelPoint(points, Boolean(arrow.roundness));
  draft.set(label.id, { x: at.x - label.width / 2, y: at.y - label.height / 2 });
}

// Routes an arrow from one shape to the other through the bends.
function route(draft: Draft, id: string, from: BoardElement, to: BoardElement, bends?: Point[]): void {
  const between = bends ?? defaultBends(draft, draft.get(id)!, from, to);
  let start = edgePoint(from, between[0] ?? center(to));
  let end = edgePoint(to, between.at(-1) ?? center(from));
  if (between.length === 0) {
    const [a, b] = [center(from), center(to)];
    // Shapes that touch or overlap leave no room between their edges.
    if ((end.x - start.x) * (b.x - a.x) + (end.y - start.y) * (b.y - a.y) <= 0) [start, end] = [a, b];
  }
  setPoints(draft, id, [start, ...between, end]);
}

// Runs an arrow through waypoints that were given. An end that is attached to
// nothing stays where it is.
function routeVia(draft: Draft, id: string, via: Point[]): void {
  const arrow = draft.get(id)!;
  const points = pointsOf(arrow);
  const from = draft.get(boundTo(arrow, 'start'));
  const to = draft.get(boundTo(arrow, 'end'));
  setPoints(draft, id, [from ? attachPoint(from, via[0]) : points[0], ...via, to ? attachPoint(to, via.at(-1)!) : points.at(-1)!]);
}

export const isBindable = (e: BoardElement) =>
  isShape(e) || isSticky(e) || isColumn(e) || e.type === 'image' || (e.type === 'text' && !e.containerId);

function connect(draft: Draft, edge: EdgeInput, from: BoardElement, to: BoardElement, bends?: Point[]): string {
  const arrowAt = edge.arrow ?? 'end';
  const binding = (e: BoardElement) => ({ elementId: e.id, focus: 0, gap: GAP });
  const { id } = draft.add(
    base('arrow', {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      strokeWidth: 2,
      strokeStyle: edge.style ?? 'solid',
      strokeColor: stroke(edge.color ?? 'black'),
      // Through waypoints with sharp corners: a curve swings wide of them.
      roundness: edge.via?.length ? null : { type: 2 },
      points: [],
      lastCommittedPoint: null,
      startBinding: binding(from),
      endBinding: binding(to),
      startArrowhead: arrowAt === 'start' || arrowAt === 'both' ? 'arrow' : null,
      endArrowhead: arrowAt === 'end' || arrowAt === 'both' ? 'arrow' : null,
      elbowed: false,
      index: draft.nextIndex(),
      customData: { by: 'claude', ...(edge.via?.length ? { via: true } : {}) },
    }),
  );
  for (const end of new Set([from.id, to.id])) {
    draft.set(end, { boundElements: [...(draft.get(end)!.boundElements ?? []), { type: 'arrow', id }] });
  }
  if (edge.via?.length) routeVia(draft, id, edge.via);
  else route(draft, id, from, to, bends);
  if (edge.text) {
    const arrow = draft.get(id)!;
    setLabel(draft, id, edge.text, labelPoint(pointsOf(arrow), Boolean(arrow.roundness)));
  }
  return id;
}

// Reroutes an arrow after one or both of its shapes moved or were resized.
function reroute(draft: Draft, arrow: BoardElement, original: Map<string, BoardElement>): void {
  const from = draft.get(boundTo(arrow, 'start'));
  const to = draft.get(boundTo(arrow, 'end'));
  const via = arrow.customData?.via === true && !arrow.elbowed;
  if (from && to && arrow.customData?.by === 'claude' && !arrow.elbowed && !via) return route(draft, arrow.id, from, to);

  // An arrow with waypoints, or someone else's, keeps its bends; each end
  // keeps its place on its shape, or meets it anew from the waypoint.
  const points = pointsOf(arrow);
  if (points.length < 2) return;
  const follow = (p: Point, now: BoardElement | undefined): Point => {
    const was = now && original.get(now.id);
    if (!was) return p;
    return {
      x: now.x + (was.width ? ((p.x - was.x) * now.width) / was.width : p.x - was.x),
      y: now.y + (was.height ? ((p.y - was.y) * now.height) / was.height : p.y - was.y),
    };
  };
  const last = points.length - 1;
  const [start, end] = [follow(points[0], from), follow(points[last], to)];
  const [ds, de] = [
    { x: start.x - points[0].x, y: start.y - points[0].y },
    { x: end.x - points[last].x, y: end.y - points[last].y },
  ];
  // Both ends moved alike: so does everything between.
  if (Math.hypot(ds.x - de.x, ds.y - de.y) < 0.01) {
    return setPoints(draft, arrow.id, points.map((p) => ({ x: p.x + ds.x, y: p.y + ds.y })));
  }
  if (via && last > 1) return routeVia(draft, arrow.id, points.slice(1, last));
  let bends = points.slice(1, last).map((p) => ({ ...p }));
  if (arrow.elbowed) {
    // Segments stay horizontal or vertical: the bend next to an end moves
    // along with it, across the segment that joins them.
    const level = (a: Point, b: Point) => Math.abs(a.y - b.y) <= Math.abs(a.x - b.x);
    if (bends.length === 0) {
      bends = level(points[0], points[last])
        ? [{ x: (start.x + end.x) / 2, y: start.y }, { x: (start.x + end.x) / 2, y: end.y }]
        : [{ x: start.x, y: (start.y + end.y) / 2 }, { x: end.x, y: (start.y + end.y) / 2 }];
    } else {
      const [first, final] = [bends[0], bends[bends.length - 1]];
      const [firstLevel, finalLevel] = [level(points[0], points[1]), level(points[last - 1], points[last])];
      first[firstLevel ? 'y' : 'x'] = start[firstLevel ? 'y' : 'x'];
      final[finalLevel ? 'y' : 'x'] = end[finalLevel ? 'y' : 'x'];
    }
    draft.set(arrow.id, { fixedSegments: null });
  }
  setPoints(draft, arrow.id, [start, ...bends, end]);
}

function removeConnector(draft: Draft, id: string): void {
  const arrow = draft.get(id)!;
  for (const end of new Set([boundTo(arrow, 'start'), boundTo(arrow, 'end')])) {
    const shape = draft.get(end);
    if (shape) draft.set(shape.id, { boundElements: (shape.boundElements ?? []).filter((b) => b.id !== id) });
  }
  const label = labelOf(draft, id);
  if (label) draft.set(label.id, { isDeleted: true });
  draft.set(id, { isDeleted: true });
}

// An edit, with what it does to connectors: they follow the shapes and notes
// that moved, and go with the ones that were deleted.
export function withConnectors(elements: readonly SyncedElement[], changed: readonly BoardElement[]): BoardElement[] {
  const original = new Map(live(elements).map((e) => [e.id, e]));
  const draft = new Draft(elements, changed);
  const moved = new Set<string>();
  const deleted = new Set<string>();
  for (const now of changed) {
    const was = original.get(now.id);
    if (!was || !isBindable(was)) continue;
    if (now.isDeleted) deleted.add(now.id);
    else if (now.x !== was.x || now.y !== was.y || now.width !== was.width || now.height !== was.height || now.type !== was.type) {
      moved.add(now.id);
    }
  }
  if (moved.size === 0 && deleted.size === 0) return [...changed];
  for (const arrow of draft.live.filter(isConnector)) {
    const ends = [boundTo(arrow, 'start'), boundTo(arrow, 'end')];
    if (ends.some((id) => id !== null && deleted.has(id))) removeConnector(draft, arrow.id);
    else if (ends.some((id) => id !== null && moved.has(id))) reroute(draft, arrow, original);
  }
  return draft.changed;
}

// Connectors that run through a shape or note they don't join, among those
// where the connector or the shape is one of `changed`. A shape around one of
// the ends doesn't count: there is no way out of it.
export function crossings(elements: readonly SyncedElement[], changed: readonly BoardElement[]): string[] {
  const all = live(elements);
  const byId = new Map(all.map((e) => [e.id, e]));
  const touched = new Set(changed.map((e) => e.id));
  const labels = new Map(all.filter((e) => e.type === 'text' && e.containerId).map((e) => [e.containerId!, String(e.originalText ?? e.text)]));
  const name = (e: BoardElement | undefined) => (e ? `"${(labels.get(e.id) ?? e.text ?? e.type).replace(/\s+/g, ' ').slice(0, 40)}"` : 'a point');
  const around = (outer: BoardElement, inner: BoardElement | undefined) =>
    inner !== undefined &&
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height;
  const shapes = all.filter((e) => isShape(e) || isSticky(e) || e.type === 'image');
  const warnings: string[] = [];
  for (const arrow of all.filter(isConnector)) {
    const [from, to] = [byId.get(boundTo(arrow, 'start') ?? ''), byId.get(boundTo(arrow, 'end') ?? '')];
    const line = outline(pointsOf(arrow), Boolean(arrow.roundness) && !arrow.elbowed);
    for (const shape of shapes) {
      if (shape === from || shape === to || !(touched.has(arrow.id) || touched.has(shape.id))) continue;
      if (around(shape, from) || around(shape, to) || !crosses(shape, line)) continue;
      warnings.push(`Connector ${arrow.id} (${name(from)} to ${name(to)}) crosses ${name(shape)} (${shape.id}).`);
    }
  }
  const MOST = 30;
  return warnings.length > MOST ? [...warnings.slice(0, MOST), `And ${warnings.length - MOST} more crossings.`] : warnings;
}

// --- Drawing --------------------------------------------------------------

type Sized = NodeInput & { shape: ShapeType; width: number; height: number };

// Places nodes in layers along the edges (dagre), with bends for the edges
// that have to go around something. Positions are from the block's top left.
function layOut(nodes: Sized[], edges: EdgeInput[], direction: 'down' | 'right') {
  const graph = new dagre.graphlib.Graph({ multigraph: true, compound: true });
  graph.setGraph({ rankdir: direction === 'down' ? 'TB' : 'LR', nodesep: 60, ranksep: 80, edgesep: 30 });
  // Prefixed, so that a group may be named like a node.
  for (const n of nodes) {
    graph.setNode(`n:${n.key}`, { width: n.width, height: n.height });
    if (n.group) {
      graph.setNode(`g:${n.group}`, {});
      graph.setParent(`n:${n.key}`, `g:${n.group}`);
    }
  }
  edges.forEach((e, i) => {
    const label = e.text ? textSize(wrap(e.text, LABEL_FONT_SIZE, 11 * LABEL_FONT_SIZE), LABEL_FONT_SIZE) : null;
    graph.setEdge(`n:${e.from}`, `n:${e.to}`, label ? { width: label.width + 16, height: label.height + 8, labelpos: 'c' } : {}, String(i));
  });
  dagre.layout(graph);

  const at = new Map<string, Point>();
  for (const n of nodes) {
    const { x, y } = graph.node(`n:${n.key}`) as Point;
    at.set(n.key, { x: Math.round(x - n.width / 2), y: Math.round(y - n.height / 2) });
  }
  const pairs = edges.map((e) => [e.from, e.to].sort().join('\n'));
  const bends = edges.map((e, i): Point[] | undefined => {
    if (e.from === e.to) return undefined;
    const placed = graph.edge(`n:${e.from}`, `n:${e.to}`, String(i)) as { points: Point[]; x?: number; y?: number };
    const middle = placed.points.slice(1, -1);
    const a = graph.node(`n:${e.from}`) as Point;
    const b = graph.node(`n:${e.to}`) as Point;
    const alone = pairs.filter((p) => p === pairs[i]).length === 1;
    // The room dagre kept for the label is only known to be free there.
    const label = e.text && placed.x !== undefined && placed.y !== undefined ? { x: placed.x, y: placed.y } : null;
    if (alone && middle.every((p) => offLine(p, a, b) < 12)) return [];
    if (!label) return simplify([a, ...middle, b]).slice(1, -1);
    const split = middle.findIndex((p) => Math.hypot(p.x - label.x, p.y - label.y) < 1);
    if (split < 0) return simplify([a, ...middle, b]).slice(1, -1);
    // As many bends before the label as after it: Excalidraw puts the label
    // on the middle point.
    const before = simplify([a, ...middle.slice(0, split), label]).slice(1, -1);
    const after = simplify([label, ...middle.slice(split + 1), b]).slice(1, -1);
    while (before.length < after.length) before.push(midpoint(before.at(-1) ?? a, label));
    while (after.length < before.length) after.unshift(midpoint(label, after[0] ?? b));
    return [...before, label, ...after];
  });
  return { at, bends };
}

const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

function offLine(p: Point, a: Point, b: Point): number {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  return length === 0 ? Math.hypot(p.x - a.x, p.y - a.y) : Math.abs((b.x - a.x) * (a.y - p.y) - (a.x - p.x) * (b.y - a.y)) / length;
}

// Leaves out points that are close to the line without them (Douglas-Peucker).
function simplify(points: Point[]): Point[] {
  if (points.length < 3) return points;
  const [first, last] = [points[0], points[points.length - 1]];
  let far = 0;
  let distance = 8;
  for (let i = 1; i < points.length - 1; i++) {
    const d = offLine(points[i], first, last);
    if (d > distance) [far, distance] = [i, d];
  }
  if (far === 0) return [first, last];
  return [...simplify(points.slice(0, far + 1)).slice(0, -1), ...simplify(points.slice(far))];
}

// The frame a point is in, the innermost if they overlap.
export function frameAt(draft: Draft, p: Point): string | null {
  const frames = draft.live.filter((e) => isColumn(e) && p.x >= e.x && p.x <= e.x + e.width && p.y >= e.y && p.y <= e.y + e.height);
  return frames.sort((a, b) => a.width * a.height - b.width * b.height)[0]?.id ?? null;
}

export function drawDiagram(
  elements: readonly SyncedElement[],
  input: { nodes: NodeInput[]; edges: EdgeInput[]; direction?: 'down' | 'right' },
): { changed: BoardElement[]; nodes: Record<string, string>; groups: Record<string, string>; connectors: string[] } {
  if (input.nodes.length + input.edges.length === 0) throw new BoardError('Nothing to draw: give nodes, edges or both.');
  const draft = new Draft(elements);
  const sized = new Map<string, Sized>();
  for (const n of input.nodes) {
    if (sized.has(n.key)) throw new BoardError(`Two nodes have the key "${n.key}".`);
    if ((n.x === undefined) !== (n.y === undefined)) throw new BoardError(`Node "${n.key}": give both x and y, or neither.`);
    const shape = n.shape ?? 'rectangle';
    if (shape === 'text' && !n.text?.trim()) throw new BoardError(`Node "${n.key}": a text node needs text.`);
    sized.set(n.key, { ...n, shape, ...fit(shape, n.text ?? '', n.width, n.height) });
  }
  // Checked before anything is drawn.
  for (const e of input.edges) {
    for (const end of [e.from, e.to]) {
      if (sized.has(end)) continue;
      const existing = draft.get(end);
      if (!existing || !isBindable(existing)) {
        throw new BoardError(`No node "${end}" to connect: use the key of a node in this call, or the id of a shape, note or text from read_board.`);
      }
    }
  }

  for (const e of input.edges) {
    const floating = e.via?.length ? [e.from, e.to].find((end) => sized.get(end) && sized.get(end)!.x === undefined) : undefined;
    if (floating !== undefined) {
      throw new BoardError(`The edge from "${e.from}" to "${e.to}" has via, so give node "${floating}" its x and y: waypoints are places on the board.`);
    }
  }

  // Nodes without a position are laid out together, below everything else.
  const nodes = [...sized.values()];
  const free = nodes.filter((n) => n.x === undefined);
  const isFree = new Set(free.map((n) => n.key));
  const inside = input.edges.filter((e) => isFree.has(e.from) && isFree.has(e.to));
  const placed = layOut(free, inside, input.direction ?? 'down');
  const fixed = nodes.filter((n) => n.x !== undefined) as (Sized & Point)[];
  const above = bounds([...draft.live, ...(fixed as unknown as BoardElement[])]);
  // Room for the name above a group's frame, too.
  const margin = free.some((n) => n.group) ? GROUP_PADDING : 0;
  const origin = above ? { x: Math.round(above.minX) + margin, y: Math.round(above.maxY) + 60 + 2 * margin } : { x: 0, y: 0 };
  const position = (n: Sized): Point => {
    const at = placed.at.get(n.key);
    return at ? { x: origin.x + at.x, y: origin.y + at.y } : { x: n.x!, y: n.y! };
  };

  // Frames first: they are drawn below what is in them.
  const groups: Record<string, string> = {};
  for (const name of new Set(nodes.flatMap((n) => (n.group ? [n.group] : [])))) {
    const members = nodes.filter((n) => n.group === name).map((n) => ({ ...n, ...position(n) }));
    const box = bounds(members as unknown as BoardElement[])!;
    groups[name] = draft.add(
      base('frame', {
        x: box.minX - GROUP_PADDING,
        y: box.minY - GROUP_PADDING,
        width: box.maxX - box.minX + 2 * GROUP_PADDING,
        height: box.maxY - box.minY + 2 * GROUP_PADDING,
        name,
        roughness: 0,
        strokeColor: '#bbb',
        index: draft.nextIndex(),
      }),
    ).id;
  }

  const ids: Record<string, string> = {};
  for (const n of nodes) {
    const at = position(n);
    const box = { ...at, width: n.width, height: n.height };
    const frameId = n.group ? groups[n.group] : placed.at.has(n.key) ? null : frameAt(draft, { x: at.x + n.width / 2, y: at.y + n.height / 2 });
    if (n.shape === 'text') {
      const text = wrap(n.text!, FONT_SIZE, WRAP_AT.text).join('\n');
      ids[n.key] = draft.add(
        base('text', {
          ...box,
          ...TEXT_FIELDS,
          fontSize: FONT_SIZE,
          text,
          originalText: text,
          textAlign: 'left',
          verticalAlign: 'top',
          containerId: null,
          frameId,
          index: draft.nextIndex(),
        }),
      ).id;
      continue;
    }
    const shape = draft.add(
      base(n.shape, {
        ...box,
        strokeWidth: 2,
        backgroundColor: fill(n.color ?? 'none'),
        roundness: n.shape === 'rectangle' ? { type: 3 } : { type: 2 },
        frameId,
        index: draft.nextIndex(),
        customData: { by: 'claude' },
      }),
    );
    ids[n.key] = shape.id;
    if (n.text) setLabel(draft, shape.id, n.text, center(shape));
  }

  const connectors = input.edges.map((e) => {
    const [from, to] = [e.from, e.to].map((end) => draft.get(ids[end] ?? end)!);
    const bends = placed.bends[inside.indexOf(e)]?.map((p) => ({ x: origin.x + p.x, y: origin.y + p.y }));
    return connect(draft, e, from, to, bends);
  });
  return { changed: draft.changed, nodes: ids, groups, connectors };
}

// --- Changing and deleting ------------------------------------------------

function find(draft: Draft, id: string): BoardElement {
  const e = draft.get(id);
  if (!e) throw new BoardError(`Nothing with id "${id}" on this board. Read the board for ids.`);
  if (isSticky(e)) throw new BoardError(`"${id}" is a sticky note: use update_note, move_note or delete_note.`);
  if (e.type === 'text' && e.containerId) throw new BoardError(`"${id}" is a label: use the id of its shape or connector, "${e.containerId}".`);
  return e;
}

export function updateDiagram(elements: readonly SyncedElement[], changes: ChangeInput[]): BoardElement[] {
  const draft = new Draft(elements);
  for (const change of changes) {
    const e = find(draft, change.id);
    const refuse = (kind: string, ...fields: (keyof ChangeInput)[]) => {
      const given = fields.filter((f) => change[f] !== undefined);
      if (given.length > 0) throw new BoardError(`"${e.id}" is ${kind}: it has no ${given.join(' or ')} to change.`);
    };
    if (isConnector(e)) {
      refuse('a connector', 'x', 'y', 'width', 'height', 'shape');
      const fields: Partial<BoardElement> = {};
      if (change.style) fields.strokeStyle = change.style;
      if (change.color) fields.strokeColor = stroke(change.color);
      if (change.arrow) {
        fields.startArrowhead = change.arrow === 'start' || change.arrow === 'both' ? (e.startArrowhead ?? 'arrow') : null;
        fields.endArrowhead = change.arrow === 'end' || change.arrow === 'both' ? (e.endArrowhead ?? 'arrow') : null;
      }
      if (change.via) {
        // No waypoints: straight again, whoever drew it.
        const straight = change.via.length === 0;
        fields.roundness = straight ? { type: 2 } : null;
        fields.customData = { ...(e.customData ?? {}), by: 'claude', via: !straight };
        if (e.elbowed) Object.assign(fields, { elbowed: false, fixedSegments: null, startIsSpecial: null, endIsSpecial: null });
      }
      if (Object.keys(fields).length > 0) draft.set(e.id, fields);
      if (change.via?.length) routeVia(draft, e.id, change.via);
      else if (change.via) {
        const [from, to] = [draft.get(boundTo(e, 'start')), draft.get(boundTo(e, 'end'))];
        if (from && to) route(draft, e.id, from, to);
        else setPoints(draft, e.id, [pointsOf(e)[0], pointsOf(e).at(-1)!]);
      }
      if (change.text !== undefined) {
        const now = draft.get(e.id)!;
        setLabel(draft, e.id, change.text, labelPoint(pointsOf(now), Boolean(now.roundness)));
      }
      continue;
    }
    if (e.type === 'text') {
      refuse('text', 'width', 'height', 'shape', 'color', 'style', 'arrow', 'via');
      const fields: Partial<BoardElement> = { x: change.x ?? e.x, y: change.y ?? e.y };
      if (change.text !== undefined) {
        if (!change.text.trim()) throw new BoardError(`"${e.id}" is text: delete it with delete_from_diagram instead of emptying it.`);
        const fontSize = Number(e.fontSize ?? FONT_SIZE);
        const lines = wrap(change.text, fontSize, (WRAP_AT.text * fontSize) / FONT_SIZE);
        Object.assign(fields, textSize(lines, fontSize), {
          text: lines.join('\n'),
          originalText: lines.join('\n'),
          autoResize: true,
          customData: { ...(e.customData ?? {}), layout: true },
        });
      }
      const now = draft.set(e.id, fields);
      if (change.x !== undefined || change.y !== undefined) draft.set(e.id, { frameId: frameAt(draft, center(now)) });
      continue;
    }
    if (e.type === 'line') {
      refuse('a line', 'text', 'x', 'y', 'width', 'height', 'shape', 'arrow', 'via');
      draft.set(e.id, {
        ...(change.color ? { strokeColor: stroke(change.color) } : {}),
        ...(change.style ? { strokeStyle: change.style } : {}),
      });
      continue;
    }
    if (!isShape(e)) throw new BoardError(`"${e.id}" is a ${e.type}: only shapes, text, lines and connectors can be changed.`);
    refuse('a shape', 'arrow', 'via');

    const label = labelOf(draft, e.id);
    const text = change.text ?? String(label?.originalText ?? label?.text ?? '');
    const type = change.shape ?? (e.type as Exclude<ShapeType, 'text'>);
    const resized = change.text !== undefined || change.shape !== undefined || change.width !== undefined || change.height !== undefined;
    let { x, y, width, height } = e;
    if (resized) {
      // Grows for its text, but shrinks only when told to; around its center.
      const needs = fit(type, text);
      width = change.width ?? Math.max(e.width, text ? needs.width : 0);
      height = fit(type, text, width, change.height ?? e.height).height;
      x -= (width - e.width) / 2;
      y -= (height - e.height) / 2;
    }
    x = change.x ?? x;
    y = change.y ?? y;
    const now = draft.set(e.id, {
      x,
      y,
      width,
      height,
      ...(change.shape ? { type, roundness: type === 'rectangle' ? { type: 3 } : { type: 2 } } : {}),
      ...(change.color ? { backgroundColor: fill(change.color), fillStyle: 'solid' } : {}),
      ...(change.style ? { strokeStyle: change.style } : {}),
    });
    if (change.x !== undefined || change.y !== undefined) {
      const frameId = frameAt(draft, center(now));
      draft.set(e.id, { frameId });
      if (label) draft.set(label.id, { frameId });
    }
    if (resized) setLabel(draft, e.id, text, center(now));
    else if (label) draft.set(label.id, { x: label.x + x - e.x, y: label.y + y - e.y });
  }
  return draft.changed;
}

// Deletes shapes with their labels, text, lines and connectors
// (withConnectors deletes a shape's connectors), frames without what is in
// them, and drawings, by the id of their group, with everything in them.
export function deleteFromDiagram(elements: readonly SyncedElement[], ids: string[]): BoardElement[] {
  const draft = new Draft(elements);
  for (const id of new Set(ids)) {
    const members = draft.live.filter((m) => m.groupIds?.includes(id));
    if (members.length > 0) {
      const note = members.find(isSticky);
      if (note) throw new BoardError(`"${id}" is the group of a sticky note: use delete_note with "${note.id}".`);
      for (const m of members) {
        if (isConnector(m)) removeConnector(draft, m.id);
        else {
          const label = labelOf(draft, m.id);
          if (label) draft.set(label.id, { isDeleted: true });
          draft.set(m.id, { isDeleted: true });
        }
      }
      continue;
    }
    // Deleted with its drawing or shape a moment ago.
    if (!draft.get(id) && draft.elements.has(id) && ids.length > 1) continue;
    const e = find(draft, id);
    if (isConnector(e)) {
      removeConnector(draft, id);
      continue;
    }
    if (isColumn(e)) {
      if (draft.live.some((n) => n.frameId === id && isSticky(n))) {
        throw new BoardError(`"${columnName(e)}" has sticky notes in it: move or delete them first.`);
      }
      for (const child of draft.live.filter((c) => c.frameId === id)) draft.set(child.id, { frameId: null });
    } else if (!isShape(e) && e.type !== 'text' && e.type !== 'line') {
      throw new BoardError(`"${id}" is a ${e.type}: only shapes, text, lines, connectors, groups and drawings can be deleted.`);
    }
    const label = labelOf(draft, id);
    if (label) draft.set(label.id, { isDeleted: true });
    draft.set(id, { isDeleted: true });
  }
  return draft.changed;
}
