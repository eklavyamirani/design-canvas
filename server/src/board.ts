import { randomBytes, randomInt } from 'node:crypto';
import { generateNKeysBetween } from 'fractional-indexing';
import {
  bounds,
  COLUMN,
  isColumn,
  isSticky,
  STICKY,
  STICKY_COLORS,
  stickyParts,
  type BoardElement,
  type StickyColor,
} from '../../shared/board.ts';
import type { SyncedElement } from '../../shared/protocol.ts';

// Edits the MCP tools make to a room's scene (shared/board.ts has the model).
// Each function takes the current elements and returns the elements it
// creates or changes, as new objects with a higher version, ready for
// Room.apply. Elements are written the way Excalidraw 0.18 writes them; the
// editor's restoreElements fills in anything left out, and lays out the text
// of notes marked customData.layout (src/collab/Collab.ts), since wrapping
// needs the font's real metrics.

export class BoardError extends Error {}

export const nonce = () => randomInt(1, 2 ** 31 - 1);
export const newId = () => randomBytes(15).toString('base64url');

export function live(elements: readonly SyncedElement[]): BoardElement[] {
  return (elements as unknown as BoardElement[]).filter((e) => !e.isDeleted);
}

// Fractional indices above every element, so new ones are drawn on top.
export function topIndices(elements: readonly SyncedElement[], n: number): string[] {
  let max: string | null = null;
  for (const e of elements) {
    const index = (e as BoardElement).index;
    if (typeof index === 'string' && (max === null || index > max)) max = index;
  }
  return generateNKeysBetween(max, null, n);
}

export function base(type: string, fields: Partial<BoardElement> & { x: number; y: number; width: number; height: number }) {
  return {
    id: newId(),
    type,
    angle: 0,
    strokeColor: '#1e1e1e',
    backgroundColor: 'transparent',
    fillStyle: 'solid',
    strokeWidth: 1,
    strokeStyle: 'solid',
    roughness: 1,
    opacity: 100,
    groupIds: [] as string[],
    frameId: null,
    roundness: null,
    seed: nonce(),
    version: 1,
    versionNonce: nonce(),
    isDeleted: false,
    boundElements: null,
    updated: Date.now(),
    link: null,
    locked: false,
    ...fields,
  };
}

// A changed copy that wins over the original everywhere (shared/protocol.ts wins()).
export function edited<T extends BoardElement>(element: T, changes: Partial<BoardElement>): T {
  return { ...element, ...changes, version: element.version + 1, versionNonce: nonce(), updated: Date.now() };
}

// Wrapping estimate for sizing a note; the editor re-wraps with real metrics.
// Excalifont averages about 0.55 em a character; 0.6 leaves room.
function estimateLines(text: string, width: number): number {
  const perLine = Math.max(1, Math.floor(width / (STICKY.fontSize * 0.6)));
  return text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
}

function textHeight(lines: number): number {
  return Math.ceil(lines * STICKY.fontSize * STICKY.lineHeight);
}

function noteHeight(text: string): number {
  const lines = estimateLines(text, STICKY.width - 2 * STICKY.padding);
  return Math.max(STICKY.minHeight, textHeight(lines) + 2 * STICKY.padding);
}

function textElement(text: string, container: { id: string; x: number; y: number; width: number }, extra: Partial<BoardElement>) {
  const width = container.width - 2 * STICKY.padding;
  return base('text', {
    x: container.x + STICKY.padding,
    y: container.y + STICKY.padding,
    width,
    height: textHeight(estimateLines(text, width)),
    fontSize: STICKY.fontSize,
    fontFamily: STICKY.fontFamily,
    text,
    textAlign: 'left',
    verticalAlign: 'top',
    containerId: container.id,
    originalText: text,
    autoResize: true,
    lineHeight: STICKY.lineHeight,
    customData: { layout: true },
    ...extra,
  });
}

export function findColumn(elements: readonly SyncedElement[], name: string): BoardElement {
  const columns = live(elements).filter(isColumn);
  const wanted = name.trim().toLowerCase();
  const match =
    columns.find((c) => c.id === name) ??
    columns.find((c) => String(c.name ?? '').trim().toLowerCase() === wanted) ??
    columns.find((c) => String(c.name ?? '').trim().toLowerCase().startsWith(wanted));
  if (!match) {
    const names = columns.map((c) => c.name || 'Untitled column');
    throw new BoardError(`No column "${name}". Columns: ${names.length ? names.join(', ') : 'none'}`);
  }
  return match;
}

export function findNote(elements: readonly SyncedElement[], id: string): BoardElement {
  const note = live(elements).find((e) => e.id === id && isSticky(e));
  if (!note) throw new BoardError(`No sticky note with id "${id}" on this board. Read the board for note ids.`);
  return note;
}

// Where the next note of a column goes: below its last note.
function slotInColumn(elements: BoardElement[], column: BoardElement, ignore: Set<string>) {
  const notes = elements.filter((e) => isSticky(e) && e.frameId === column.id && !ignore.has(e.id));
  const bottom = notes.reduce((y, n) => Math.max(y, n.y + n.height), column.y + COLUMN.padding - COLUMN.noteGap);
  return { x: column.x + (column.width - STICKY.width) / 2, y: bottom + COLUMN.noteGap };
}

// A column grows to hold what was added to it.
function fitColumn(column: BoardElement, bottom: number): BoardElement[] {
  const needed = bottom + COLUMN.padding - column.y;
  return needed > column.height ? [edited(column, { height: needed })] : [];
}

// Free notes go in a row under everything else on the canvas.
function freeSlot(elements: BoardElement[]) {
  const free = elements.filter((e) => isSticky(e) && !e.frameId);
  const box = bounds(elements);
  if (!box) return { x: 0, y: 0 };
  const lastRowTop = free.length ? Math.max(...free.map((n) => n.y)) : null;
  if (lastRowTop !== null) {
    const row = free.filter((n) => n.y === lastRowTop);
    const right = Math.max(...row.map((n) => n.x + n.width));
    if (right + STICKY.width < box.minX + 6 * (STICKY.width + COLUMN.noteGap)) {
      return { x: right + COLUMN.noteGap, y: lastRowTop };
    }
  }
  return { x: box.minX, y: box.maxY + COLUMN.gap };
}

export function addNote(
  elements: readonly SyncedElement[],
  options: { text: string; color?: StickyColor; column?: string },
): { created: BoardElement; changed: BoardElement[] } {
  const scene = live(elements);
  const column = options.column ? findColumn(elements, options.column) : null;
  const at = column ? slotInColumn(scene, column, new Set()) : freeSlot(scene);
  const height = noteHeight(options.text);
  const group = newId();
  const [rectIndex, textIndex] = topIndices(elements, 2);
  const rect = base('rectangle', {
    x: at.x,
    y: at.y,
    width: STICKY.width,
    height,
    backgroundColor: STICKY_COLORS[options.color ?? 'yellow'],
    strokeColor: 'transparent',
    roughness: 0,
    roundness: { type: 3 },
    groupIds: [group],
    frameId: column?.id ?? null,
    index: rectIndex,
    customData: { sticky: true, by: 'claude' },
  });
  const changed: BoardElement[] = [rect];
  if (options.text) {
    const text = textElement(options.text, rect, { groupIds: [group], frameId: column?.id ?? null, index: textIndex });
    rect.boundElements = [{ type: 'text', id: text.id }];
    changed.push(text);
  }
  if (column) changed.push(...fitColumn(column, at.y + height));
  return { created: rect, changed };
}

export function updateNote(
  elements: readonly SyncedElement[],
  id: string,
  options: { text?: string; color?: StickyColor },
): BoardElement[] {
  const scene = live(elements);
  const note = findNote(elements, id);
  const parts = stickyParts(note, scene);
  const bound = parts.find((p) => p.type === 'text' && p.containerId === note.id);
  const changed: BoardElement[] = [];
  let noteChanges: Partial<BoardElement> = {};
  if (options.color) noteChanges.backgroundColor = STICKY_COLORS[options.color];
  if (options.text !== undefined) {
    const height = Math.max(note.height, noteHeight(options.text));
    if (height !== note.height) noteChanges.height = height;
    if (bound && options.text) {
      changed.push(
        edited(bound, {
          text: options.text,
          originalText: options.text,
          x: note.x + STICKY.padding,
          y: note.y + STICKY.padding,
          width: note.width - 2 * STICKY.padding,
          height: textHeight(estimateLines(options.text, note.width - 2 * STICKY.padding)),
          textAlign: 'left',
          verticalAlign: 'top',
          customData: { ...(bound.customData ?? {}), layout: true },
        }),
      );
    } else if (bound) {
      changed.push(edited(bound, { isDeleted: true }));
      noteChanges.boundElements = (note.boundElements ?? []).filter((b) => b.id !== bound.id);
    } else if (options.text) {
      const [index] = topIndices(elements, 1);
      const text = textElement(options.text, note, { groupIds: note.groupIds ?? [], frameId: note.frameId ?? null, index });
      changed.push(text);
      noteChanges.boundElements = [...(note.boundElements ?? []), { type: 'text', id: text.id }];
    }
    if (noteChanges.height && note.frameId) {
      const column = scene.find((e) => e.id === note.frameId);
      if (column) changed.push(...fitColumn(column, note.y + (noteChanges.height as number)));
    }
  }
  if (Object.keys(noteChanges).length > 0) changed.unshift(edited(note, noteChanges));
  return changed;
}

// Moves a note, with its text and handwriting, to the end of a column, or
// out of columns when column is null.
export function moveNote(elements: readonly SyncedElement[], id: string, columnName: string | null): BoardElement[] {
  const scene = live(elements);
  const note = findNote(elements, id);
  const column = columnName === null ? null : findColumn(elements, columnName);
  if (column && note.frameId === column.id) return [];
  const parts = stickyParts(note, scene);
  const ignore = new Set(parts.map((p) => p.id));
  const rest = scene.filter((e) => !ignore.has(e.id));
  const at = column ? slotInColumn(rest, column, ignore) : freeSlot(rest);
  const dx = at.x - note.x;
  const dy = at.y - note.y;
  const changed = parts.map((p) => edited(p, { x: p.x + dx, y: p.y + dy, frameId: column?.id ?? null }));
  if (column) changed.push(...fitColumn(column, at.y + note.height));
  return changed;
}

export function deleteNote(elements: readonly SyncedElement[], id: string): BoardElement[] {
  const note = findNote(elements, id);
  return stickyParts(note, live(elements)).map((p) => edited(p, { isDeleted: true }));
}

// New columns go to the right of the existing ones, level with the first.
export function addColumns(elements: readonly SyncedElement[], names: string[]): BoardElement[] {
  const scene = live(elements);
  const columns = scene.filter(isColumn);
  const box = bounds(columns.length ? columns : scene);
  let x = columns.length ? box!.maxX + COLUMN.gap : box ? box.minX : 0;
  const y = columns.length ? Math.min(...columns.map((c) => c.y)) : box ? box.maxY + COLUMN.gap * 2 : 0;
  const height = columns.length ? Math.max(...columns.map((c) => c.height)) : COLUMN.height;
  const indices = topIndices(elements, names.length);
  return names.map((name, i) => {
    const frame = base('frame', { x, y, width: COLUMN.width, height, name, index: indices[i], roughness: 0, strokeColor: '#bbb' });
    x += COLUMN.width + COLUMN.gap;
    return frame;
  });
}

export function renameColumn(elements: readonly SyncedElement[], column: string, name: string): BoardElement[] {
  return [edited(findColumn(elements, column), { name })];
}

// A title for a board Claude starts, above where its columns go.
export function addTitle(elements: readonly SyncedElement[], title: string): BoardElement[] {
  const [index] = topIndices(elements, 1);
  const fontSize = 36;
  return [
    base('text', {
      x: 0,
      y: -80,
      width: Math.ceil(title.length * fontSize * 0.6),
      height: Math.ceil(fontSize * STICKY.lineHeight),
      fontSize,
      fontFamily: STICKY.fontFamily,
      text: title,
      originalText: title,
      textAlign: 'left',
      verticalAlign: 'top',
      containerId: null,
      autoResize: true,
      lineHeight: STICKY.lineHeight,
      index,
      customData: { title: true },
    }),
  ];
}
