import { bounds, isConnector, type BoardElement } from '../../shared/board.ts';
import type { SyncedElement } from '../../shared/protocol.ts';
import { base, BoardError, newId } from './board.ts';
import { aimed, Draft, isBindable } from './diagram.ts';
import { rounded, shiftFor, type Place } from './drawing.ts';

// Adds the drawing in an Excalidraw file, or in what Excalidraw copies to the
// clipboard, to a board. The file is anyone's, so elements are built anew from
// the fields known here, checked, rather than copied.

const TYPES = ['rectangle', 'ellipse', 'diamond', 'text', 'line', 'arrow', 'freedraw', 'frame', 'magicframe'];
const ARROWHEADS = ['arrow', 'bar', 'dot', 'circle', 'circle_outline', 'triangle', 'triangle_outline', 'diamond', 'diamond_outline', 'crowfoot_one', 'crowfoot_many', 'crowfoot_one_or_many'];
const FARTHEST = 10_000_000;

type Raw = Record<string, unknown>;

const isObject = (v: unknown): v is Raw => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, fallback: string) => (typeof v === 'string' ? v : fallback);
const color = (v: unknown, fallback: string) => (typeof v === 'string' && /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/.test(v) ? v : fallback);
const oneOf = <T>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);
const within = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;

function parse(content: string): Raw[] {
  let data: unknown;
  try {
    data = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new BoardError(`content is not valid JSON (${(error as Error).message}). Give the whole text of an .excalidraw file.`);
  }
  if (!isObject(data) || !['excalidraw', 'excalidraw/clipboard'].includes(String(data.type)) || !Array.isArray(data.elements)) {
    throw new BoardError('content is not an Excalidraw drawing: its "type" must be "excalidraw" or "excalidraw/clipboard", with an "elements" list.');
  }
  return data.elements.map((e, i) => {
    if (!isObject(e) || typeof e.type !== 'string') throw new BoardError(`Element ${i} of the file is not an Excalidraw element.`);
    return e;
  });
}

export function importExcalidraw(
  elements: readonly SyncedElement[],
  content: string,
  place: Place = 'below',
): { changed: BoardElement[]; counts: Record<string, number>; bounds: ReturnType<typeof rounded>; warnings: string[] } {
  const skipped = new Map<string, number>();
  const note = (what: string) => skipped.set(what, (skipped.get(what) ?? 0) + 1);

  const kept = parse(content).filter((e) => {
    if (e.isDeleted === true) return false;
    const type = e.type as string;
    if (type === 'image') note('image (images are not imported)');
    else if (!TYPES.includes(type)) note(`${type.slice(0, 40)} (not a type that can be imported)`);
    else if (isEmpty(e)) note(`${type} with nothing to see`);
    else return true;
    return false;
  });
  if (kept.length === 0) throw new BoardError(['Nothing in the file can be imported.', ...summary(skipped)].join(' '));

  // Every id is new. Groups get new ids too: importing twice makes two groups.
  const ids = new Map<string, string>();
  for (const e of kept) if (typeof e.id === 'string' && !ids.has(e.id)) ids.set(e.id, newId());
  const groups = new Map<string, string>();
  const groupId = (old: string) => groups.get(old) ?? groups.set(old, newId()).get(old)!;

  const used = new Set<string>();
  const made = kept.map((raw, i) => {
    const mapped = typeof raw.id === 'string' ? ids.get(raw.id)! : newId();
    // Of two elements with the same id, the first is the one referred to.
    const id = used.has(mapped) ? newId() : mapped;
    used.add(id);
    const ref = (old: unknown) => (typeof old === 'string' ? (ids.get(old) ?? null) : null);
    return build(raw, i, id, ref, groupId, note);
  });
  relate(made);

  const draft = new Draft(elements);
  const shift = shiftFor(draft, made, place);
  // In the file's order, which is the order they are painted in.
  for (const e of made) draft.add({ ...e, x: e.x + shift.x, y: e.y + shift.y, index: draft.nextIndex() });
  const counts: Record<string, number> = {};
  for (const e of made) counts[e.type] = (counts[e.type] ?? 0) + 1;
  return { changed: draft.changed, counts, bounds: rounded(bounds(draft.changed)!), warnings: summary(skipped) };
}

const summary = (skipped: Map<string, number>) => [...skipped].map(([what, n]) => `Left out ${n} × ${what}.`);

// What an editor drops when it loads it (restoreElements in Excalidraw).
function isEmpty(e: Raw): boolean {
  if (e.type === 'text') return !text(e.text, '');
  if (e.type === 'line' || e.type === 'arrow' || e.type === 'freedraw') return !Array.isArray(e.points) || e.points.length < 2;
  return e.width === 0 && e.height === 0;
}

function build(raw: Raw, i: number, id: string, ref: (old: unknown) => string | null, groupId: (old: string) => string, note: (what: string) => void): BoardElement {
  const number = (v: unknown, name: string): number => {
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > FARTHEST) {
      throw new BoardError(`Element ${i} of the file (${raw.type}) has no usable ${name}. Nothing was imported.`);
    }
    return v;
  };
  const type = raw.type === 'magicframe' ? 'frame' : (raw.type as string);
  const link = typeof raw.link === 'string' && raw.link ? raw.link : null;
  const safe = link !== null && link.length <= 2000 && /^https?:\/\//i.test(link) && URL.canParse(link);
  if (link && !safe) note('link that is not http or https (its element is kept)');
  const roundness = isObject(raw.roundness) ? raw.roundness : null;
  const element = base(type, {
    id,
    x: number(raw.x, 'x'),
    y: number(raw.y, 'y'),
    width: number(raw.width ?? 0, 'width'),
    height: number(raw.height ?? 0, 'height'),
    angle: within(raw.angle, -10, 10, 0),
    strokeColor: color(raw.strokeColor, '#1e1e1e'),
    backgroundColor: color(raw.backgroundColor, 'transparent'),
    fillStyle: oneOf(raw.fillStyle, ['solid', 'hachure', 'cross-hatch', 'zigzag'], 'solid'),
    strokeWidth: within(raw.strokeWidth, 0.1, 100, 2),
    strokeStyle: oneOf(raw.strokeStyle, ['solid', 'dashed', 'dotted'], 'solid'),
    roughness: within(raw.roughness, 0, 5, 1),
    opacity: within(raw.opacity, 0, 100, 100),
    groupIds: Array.isArray(raw.groupIds) ? raw.groupIds.filter((g) => typeof g === 'string').map(groupId) : [],
    frameId: ref(raw.frameId),
    roundness: roundness && [1, 2, 3].includes(roundness.type as number) ? { type: roundness.type } : null,
    link: safe ? link : null,
    locked: raw.locked === true,
    // How it was sketched, so that it looks the same.
    ...(Number.isSafeInteger(raw.seed) ? { seed: raw.seed } : {}),
  }) as BoardElement;

  // The one mark of this app's that is kept: without it a note is a rectangle.
  if (type === 'rectangle' && isObject(raw.customData) && raw.customData.sticky === true) element.customData = { sticky: true };
  if (type === 'frame') element.name = typeof raw.name === 'string' ? raw.name.slice(0, 200) : null;
  if (type === 'text') {
    const shown = text(raw.text, '');
    const fontSize = within(raw.fontSize, 1, 1000, 20);
    Object.assign(element, {
      text: shown,
      originalText: text(raw.originalText, shown) || shown,
      fontSize,
      fontFamily: within(raw.fontFamily, 1, 20, 5),
      textAlign: oneOf(raw.textAlign, ['left', 'center', 'right'], 'left'),
      verticalAlign: oneOf(raw.verticalAlign, ['top', 'middle', 'bottom'], 'top'),
      lineHeight: within(raw.lineHeight, 0.5, 5, 1.25),
      autoResize: raw.autoResize !== false,
      containerId: ref(raw.containerId),
    });
  }
  if (type === 'line' || type === 'arrow' || type === 'freedraw') {
    const points = (raw.points as unknown[]).map((p) => {
      const [x, y] = Array.isArray(p) ? p : [];
      return [number(x, 'points'), number(y, 'points')];
    });
    // Points are counted from the first.
    const [ox, oy] = points[0];
    element.x += ox;
    element.y += oy;
    element.points = points.map(([x, y]) => [x - ox, y - oy]);
    element.lastCommittedPoint = null;
    if (type === 'freedraw') {
      const pressures = Array.isArray(raw.pressures) ? raw.pressures.map((p) => within(p, 0, 1, 0.5)) : [];
      Object.assign(element, { pressures, simulatePressure: raw.simulatePressure === true || pressures.length === 0 });
    } else {
      const head = (v: unknown) => oneOf(v, [null, ...ARROWHEADS], null);
      const elbowed = type === 'arrow' && raw.elbowed === true;
      const bind = (v: unknown) => {
        const elementId = type === 'arrow' && isObject(v) ? ref(v.elementId) : null;
        if (!elementId || !isObject(v)) return null;
        const at = Array.isArray(v.fixedPoint) && v.fixedPoint.length === 2 ? v.fixedPoint.map((n) => within(n, -10, 10, 0.5)) : [0.5, 0.5];
        // fixedPoint only means something to elbow arrows; the focus of the
        // others is worked out from their points (aimed, in relate).
        return { elementId, focus: 0, gap: within(v.gap, 1, 100, 1), ...(elbowed ? { fixedPoint: at } : {}) };
      };
      Object.assign(element, {
        startBinding: bind(raw.startBinding),
        endBinding: bind(raw.endBinding),
        startArrowhead: head(raw.startArrowhead),
        endArrowhead: type === 'arrow' && raw.endArrowhead === undefined ? 'arrow' : head(raw.endArrowhead),
        ...(type === 'arrow' ? { elbowed } : {}),
        ...(elbowed ? { fixedSegments: null, startIsSpecial: null, endIsSpecial: null } : {}),
      });
    }
  }
  return element;
}

// Drops references to elements of the wrong kind, and writes boundElements
// from the labels and arrows themselves, so that both ends always agree.
function relate(made: BoardElement[]): void {
  const byId = new Map(made.map((e) => [e.id, e]));
  const bound = new Map<string, { type: string; id: string }[]>();
  const bind = (to: string, type: string, id: string) => {
    const list = bound.get(to) ?? bound.set(to, []).get(to)!;
    if (!list.some((b) => b.id === id)) list.push({ type, id });
  };
  for (const e of made) {
    if (e.frameId && byId.get(e.frameId)?.type !== 'frame') e.frameId = null;
    if (e.type === 'frame') e.frameId = null;
    if (e.type === 'text' && e.containerId) {
      const container = byId.get(e.containerId);
      if (container && ['rectangle', 'ellipse', 'diamond', 'arrow'].includes(container.type)) bind(container.id, 'text', e.id);
      else e.containerId = null;
    }
  }
  for (const e of made.filter(isConnector)) {
    for (const end of ['startBinding', 'endBinding'] as const) {
      const binding = e[end] as { elementId: string } | null;
      const shape = binding ? byId.get(binding.elementId) : undefined;
      if (shape && isBindable(shape)) bind(shape.id, 'arrow', e.id);
      else e[end] = null;
    }
    const points = e.points!.map(([x, y]) => ({ x: e.x + x, y: e.y + y }));
    Object.assign(e, aimed(e, points, (id) => byId.get(id)));
  }
  for (const e of made) e.boundElements = bound.get(e.id) ?? null;
}
