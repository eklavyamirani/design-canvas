// Sticky notes and Kanban columns, as plain Excalidraw elements, so they sync,
// undo, export and mix with drawings like everything else on the canvas:
//
// - A sticky note is a rectangle with customData.sticky = true, filled with
//   one of STICKY_COLORS, and usually a bound text element (its typed text).
// - Handwriting on a note is freedraw strokes that share the note's group
//   (groupIds), so they move, copy and delete with it. The editor groups a
//   stroke with the note it is drawn on (src/board/ink.ts).
// - A column is any frame. A note is in a column when its frameId is that
//   frame, which Excalidraw sets when a note is dragged in or out. Notes in a
//   column are ordered top to bottom.
// - A diagram is shapes (rectangles, ellipses, diamonds that aren't stickies,
//   and text) joined by connectors: arrows whose startBinding and endBinding
//   name the shapes they join. A label is a text bound to its shape or arrow.
//   A frame around shapes is a group; it is also a column.
// - A drawing is elements that share an Excalidraw group, so that they drag as
//   one, such as a picture made of many small shapes. A note's group isn't one.
//
// Read by the editor (src/board/) and the collab server's MCP tools
// (server/src/board.ts). Types only: no Excalidraw import, which needs a DOM.

export type BoardElement = {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  index?: string | null;
  groupIds?: readonly string[];
  frameId?: string | null;
  containerId?: string | null;
  boundElements?: readonly { id: string; type: string }[] | null;
  backgroundColor?: string;
  customData?: Record<string, unknown>;
  text?: string;
  originalText?: string;
  name?: string | null;
  points?: readonly (readonly number[])[];
  [key: string]: unknown;
};

// Excalidraw's own palette (its background color picker), lightest shade.
export const STICKY_COLORS = {
  yellow: '#ffec99',
  orange: '#ffd8a8',
  pink: '#fcc2d7',
  purple: '#d0bfff',
  blue: '#a5d8ff',
  green: '#b2f2bb',
} as const;
export type StickyColor = keyof typeof STICKY_COLORS;

// The same names for lines, in shades of Excalidraw's palette dark enough to
// read as a line, and two for wires.
export const LINE_COLORS = {
  yellow: '#f08c00',
  orange: '#e8590c',
  pink: '#c2255c',
  purple: '#6741d9',
  blue: '#1971c2',
  green: '#2f9e44',
  red: '#e03131',
  black: '#1e1e1e',
} as const;
export type LineColor = keyof typeof LINE_COLORS;

export const STICKY = {
  width: 200,
  height: 200,
  // Notes Claude writes are as tall as their text, at least this.
  minHeight: 100,
  padding: 12,
  fontSize: 20,
  // Excalifont, Excalidraw 0.18's default hand-drawn font.
  fontFamily: 5,
  lineHeight: 1.25,
} as const;

export const COLUMN = { width: 240, height: 720, gap: 40, padding: 20, noteGap: 16 } as const;

export function isSticky(element: BoardElement): boolean {
  return element.type === 'rectangle' && element.customData?.sticky === true && !element.isDeleted;
}

export function isColumn(element: BoardElement): boolean {
  return (element.type === 'frame' || element.type === 'magicframe') && !element.isDeleted;
}

// The shapes a diagram is made of, besides stickies and text.
export function isShape(element: BoardElement): boolean {
  return (
    (element.type === 'rectangle' || element.type === 'ellipse' || element.type === 'diamond') &&
    !element.isDeleted &&
    !isSticky(element)
  );
}

export function isConnector(element: BoardElement): boolean {
  return element.type === 'arrow' && !element.isDeleted;
}

// The id of the element an arrow starts or ends at, if it is attached to one.
export function boundTo(arrow: BoardElement, end: 'start' | 'end'): string | null {
  const binding = arrow[`${end}Binding`] as { elementId?: string } | null | undefined;
  return binding?.elementId ?? null;
}

export function colorName(background: string | undefined): StickyColor | string {
  const match = Object.entries(STICKY_COLORS).find(([, value]) => value === background);
  return match ? (match[0] as StickyColor) : (background ?? 'none');
}

export function lineColorName(stroke: unknown): LineColor | string {
  const match = Object.entries(LINE_COLORS).find(([, value]) => value === stroke);
  return match ? match[0] : String(stroke ?? 'black');
}

// The group a sticky's handwriting joins: its innermost group, made when the
// note is created.
export function stickyGroup(sticky: BoardElement): string | null {
  return sticky.groupIds?.[0] ?? null;
}

export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

export function bounds(elements: readonly BoardElement[]): Bounds | null {
  if (elements.length === 0) return null;
  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const e of elements) {
    // Lines and strokes: x/y is the first point, width/height may be stale
    // in older scenes, so use the points when there are any.
    if (e.points && e.points.length > 0) {
      for (const [px, py] of e.points) {
        b.minX = Math.min(b.minX, e.x + px);
        b.minY = Math.min(b.minY, e.y + py);
        b.maxX = Math.max(b.maxX, e.x + px);
        b.maxY = Math.max(b.maxY, e.y + py);
      }
      continue;
    }
    b.minX = Math.min(b.minX, e.x);
    b.minY = Math.min(b.minY, e.y);
    b.maxX = Math.max(b.maxX, e.x + e.width);
    b.maxY = Math.max(b.maxY, e.y + e.height);
  }
  return b;
}

export function contains(outer: BoardElement, x: number, y: number): boolean {
  return x >= outer.x && x <= outer.x + outer.width && y >= outer.y && y <= outer.y + outer.height;
}

// Everything that belongs to a sticky: the note, its text and its ink.
export function stickyParts(sticky: BoardElement, elements: readonly BoardElement[]): BoardElement[] {
  const group = stickyGroup(sticky);
  return elements.filter(
    (e) =>
      !e.isDeleted &&
      (e.id === sticky.id ||
        e.containerId === sticky.id ||
        (group !== null && e.groupIds?.includes(group) === true)),
  );
}

export type NoteSummary = {
  id: string;
  text: string;
  color: string;
  // Freedraw strokes on the note (handwriting); read them from the image.
  handwritingStrokes: number;
  column: string | null;
};

export type ColumnSummary = { id: string; name: string; notes: NoteSummary[] };

export type ShapeSummary = {
  id: string;
  type: string;
  text: string;
  color: string;
  x: number;
  y: number;
  width: number;
  height: number;
  // The frame (group) it is in.
  group?: string;
  // The drawing it is part of.
  drawing?: string;
};

export type LineSummary = {
  id: string;
  points: number;
  color: string;
  style: string;
  x: number;
  y: number;
  width: number;
  height: number;
  drawing?: string;
};

export type DrawingSummary = {
  // The id of the Excalidraw group.
  id: string;
  // How many elements of each type it has.
  elements: Record<string, number>;
  // How many of its shapes and lines are only counted here.
  notListed: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ConnectorSummary = {
  id: string;
  // What it joins: ids of shapes, notes, texts, frames or images. An end that
  // is attached to nothing is a point on the canvas instead.
  from: string | { x: number; y: number };
  to: string | { x: number; y: number };
  text: string;
  // Which ends have an arrowhead.
  arrow: 'end' | 'start' | 'both' | 'none';
  style: string;
  color: string;
};

export type BoardSummary = {
  // The text create_board marked as the title; else the first text by index,
  // which doesn't depend on the order elements were loaded in.
  title: string | null;
  columns: ColumnSummary[];
  // Sticky notes on the canvas outside any column.
  notes: NoteSummary[];
  shapes: ShapeSummary[];
  connectors: ConnectorSummary[];
  // Text on the canvas that is not on a note, shape or connector (titles).
  texts: { id: string; text: string; x: number; y: number; drawing?: string }[];
  lines: LineSummary[];
  drawings: DrawingSummary[];
  // Strokes not on a note: freehand writing or sketches on the canvas itself.
  looseStrokes: number;
  // Images and other drawing elements.
  otherElements: number;
};

// A drawing with more unlabelled, unconnected pieces than this lists none of
// them: hundreds of breadboard holes would bury the rest of the board.
const MOST_PIECES = 20;

// The outermost group of each element that is in one, leaving out the groups
// of notes.
function drawingIds(elements: readonly BoardElement[]): Map<string, string> {
  const ofNotes = new Set(elements.filter(isSticky).flatMap((e) => e.groupIds ?? []));
  const ids = new Map<string, string>();
  for (const e of elements) {
    const group = e.groupIds?.at(-1);
    if (group && !ofNotes.has(group)) ids.set(e.id, group);
  }
  return ids;
}

export function columnName(frame: BoardElement): string {
  return typeof frame.name === 'string' && frame.name.trim() ? frame.name : 'Untitled column';
}

function textOf(element: BoardElement): string {
  return String(element.originalText ?? element.text ?? '');
}

function byIndex(a: BoardElement, b: BoardElement): number {
  if (!a.index || !b.index) return a.index ? -1 : b.index ? 1 : 0;
  return a.index < b.index ? -1 : a.index > b.index ? 1 : 0;
}

export function summarize(all: readonly BoardElement[]): BoardSummary {
  // In the order they are painted: the database returns them in any order.
  const elements = all.filter((e) => !e.isDeleted).sort(byIndex);
  const byId = new Map(elements.map((e) => [e.id, e]));
  const frames = elements.filter(isColumn).sort((a, b) => a.x - b.x || a.y - b.y);
  const stickies = elements.filter(isSticky);
  const claimed = new Set<string>();

  const note = (sticky: BoardElement): NoteSummary => {
    const parts = stickyParts(sticky, elements);
    for (const p of parts) claimed.add(p.id);
    const text = parts
      .filter((p) => p.type === 'text')
      .map(textOf)
      .filter(Boolean)
      .join('\n');
    const frame = sticky.frameId ? byId.get(sticky.frameId) : undefined;
    return {
      id: sticky.id,
      text,
      color: colorName(sticky.backgroundColor),
      handwritingStrokes: parts.filter((p) => p.type === 'freedraw').length,
      column: frame && isColumn(frame) ? columnName(frame) : null,
    };
  };

  const order = (a: BoardElement, b: BoardElement) => a.y - b.y || a.x - b.x;
  const columns = frames.map((frame) => ({
    id: frame.id,
    name: columnName(frame),
    notes: stickies.filter((s) => s.frameId === frame.id).sort(order).map(note),
  }));
  const inColumn = new Set(frames.map((f) => f.id));
  const notes = stickies
    .filter((s) => !s.frameId || !inColumn.has(s.frameId))
    .sort(order)
    .map(note);

  // The text bound to a shape or arrow.
  const label = (container: BoardElement): string => {
    const bound = elements.filter((e) => e.type === 'text' && e.containerId === container.id);
    for (const t of bound) claimed.add(t.id);
    return bound.map(textOf).join('\n');
  };

  const drawingOf = drawingIds(elements);
  const inDrawing = (e: BoardElement) => (drawingOf.has(e.id) ? { drawing: drawingOf.get(e.id)! } : {});
  const box = (e: BoardElement) => ({ x: Math.round(e.x), y: Math.round(e.y), width: Math.round(e.width), height: Math.round(e.height) });
  const members = new Map<string, BoardElement[]>();
  for (const e of elements) {
    const id = drawingOf.get(e.id);
    if (id) members.get(id)?.push(e) ?? members.set(id, [e]);
  }
  const notListed = new Set<string>();
  const drawings = [...members].map(([id, parts]): DrawingSummary => {
    const pieces = parts.filter((e) => e.type === 'line' || (isShape(e) && !e.boundElements?.some((b) => byId.has(b.id))));
    const hidden = pieces.length > MOST_PIECES ? pieces : [];
    for (const e of hidden) notListed.add(e.id);
    const counts: Record<string, number> = {};
    for (const e of parts) counts[e.type] = (counts[e.type] ?? 0) + 1;
    const { minX, minY, maxX, maxY } = bounds(parts)!;
    return { id, elements: counts, notListed: hidden.length, ...box({ x: minX, y: minY, width: maxX - minX, height: maxY - minY } as BoardElement) };
  });

  const lines = elements
    .filter((e) => e.type === 'line' && !notListed.has(e.id))
    .sort(order)
    .map((e): LineSummary => {
      const { minX, minY, maxX, maxY } = bounds([e])!;
      return {
        id: e.id,
        points: e.points?.length ?? 0,
        color: lineColorName(e.strokeColor),
        style: String(e.strokeStyle ?? 'solid'),
        ...box({ x: minX, y: minY, width: maxX - minX, height: maxY - minY } as BoardElement),
        ...inDrawing(e),
      };
    });

  const shapes = elements
    .filter((e) => isShape(e) && !notListed.has(e.id))
    .sort(order)
    .map((e): ShapeSummary => {
      const frame = e.frameId ? byId.get(e.frameId) : undefined;
      return {
        id: e.id,
        type: e.type,
        text: label(e),
        color: e.backgroundColor === 'transparent' ? 'none' : colorName(e.backgroundColor),
        ...box(e),
        ...(frame && isColumn(frame) ? { group: columnName(frame) } : {}),
        ...inDrawing(e),
      };
    });
  const connectors = elements.filter(isConnector).map((e): ConnectorSummary => {
    const end = (which: 'start' | 'end') => {
      const id = boundTo(e, which);
      if (id && byId.has(id)) return id;
      const [px, py] = (which === 'start' ? e.points?.[0] : e.points?.at(-1)) ?? [0, 0];
      return { x: Math.round(e.x + px), y: Math.round(e.y + py) };
    };
    // Excalidraw's default when the field is missing is an arrowhead at the end.
    const [atStart, atEnd] = [Boolean(e.startArrowhead), e.endArrowhead !== null];
    return {
      id: e.id,
      from: end('start'),
      to: end('end'),
      text: label(e),
      arrow: atStart ? (atEnd ? 'both' : 'start') : atEnd ? 'end' : 'none',
      style: String(e.strokeStyle ?? 'solid'),
      color: lineColorName(e.strokeColor),
    };
  });

  const texts: BoardSummary['texts'] = [];
  let looseStrokes = 0;
  let otherElements = 0;
  for (const e of elements) {
    if (claimed.has(e.id) || isColumn(e) || isSticky(e) || isShape(e) || isConnector(e) || e.type === 'line') continue;
    if (e.type === 'text') {
      if (textOf(e)) texts.push({ id: e.id, text: textOf(e), x: Math.round(e.x), y: Math.round(e.y), ...inDrawing(e) });
    } else if (e.type === 'freedraw') looseStrokes++;
    else otherElements++;
  }
  const marked = elements.find((e) => e.type === 'text' && e.customData?.title === true && textOf(e));
  const title = marked ? textOf(marked) : (texts[0]?.text ?? null);
  return { title, columns, notes, shapes, connectors, texts, lines, drawings, looseStrokes, otherElements };
}
