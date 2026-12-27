import { bounds, isColumn, type BoardElement, type Bounds } from '../../shared/board.ts';
import type { SyncedElement } from '../../shared/protocol.ts';
import { base, newId } from './board.ts';
import { Draft, fill, FONT_SIZE, frameAt, setLabel, stroke, TEXT_FIELDS, textSize, type Fill, type LineStyle, type Stroke } from './diagram.ts';
import { center, type Point } from './geometry.ts';
import { maxTextWidth, wrap } from './text.ts';

// Free drawing, for what isn't a graph: elements exactly where they are put,
// added to the board in one batch.

export type Place = 'absolute' | 'below' | 'right';

type Style = {
  stroke?: Stroke;
  fill?: Fill;
  strokeWidth?: number;
  strokeStyle?: LineStyle;
  opacity?: number;
  rounded?: boolean;
};
export type ElementInput = Style &
  (
    | { type: 'rectangle' | 'ellipse' | 'diamond'; x: number; y: number; width: number; height: number; text?: string }
    | { type: 'text'; x: number; y: number; text: string; fontSize?: number; align?: 'left' | 'center' | 'right' }
    | { type: 'line' | 'arrow'; points: Point[] }
  );

export const rounded = ({ minX, minY, maxX, maxY }: Bounds) => ({
  x: Math.round(minX),
  y: Math.round(minY),
  width: Math.round(maxX - minX),
  height: Math.round(maxY - minY),
});

// How far to shift a batch so that it lies clear of what is on the board. On
// an empty board it stays where it is.
export function shiftFor(draft: Draft, batch: readonly BoardElement[], place: Place): Point {
  const [there, box] = [bounds(draft.live), bounds(batch)];
  if (place === 'absolute' || !there || !box) return { x: 0, y: 0 };
  // A frame's name is above it.
  const gap = 60 + (batch.some(isColumn) ? 30 : 0);
  return place === 'below' ? { x: there.minX - box.minX, y: there.maxY + gap - box.minY } : { x: there.maxX + gap - box.minX, y: there.minY - box.minY };
}

export function addElements(
  elements: readonly SyncedElement[],
  input: ElementInput[],
  options: { group?: boolean; place?: Place } = {},
): { changed: BoardElement[]; ids: string[]; drawing: string | null; bounds: ReturnType<typeof rounded>; warnings: string[] } {
  const draft = new Draft(elements);
  const drawing = options.group ? newId() : null;
  const made = input.map((e) => {
    const style = {
      strokeColor: stroke(e.stroke ?? 'black'),
      backgroundColor: fill(e.fill ?? 'none'),
      strokeWidth: e.strokeWidth ?? 2,
      strokeStyle: e.strokeStyle ?? 'solid',
      opacity: e.opacity ?? 100,
      // Clean lines: small shapes drawn by hand are hard to make out.
      roughness: 0,
      groupIds: drawing ? [drawing] : [],
      customData: { by: 'claude' },
    };
    if (e.type === 'text') {
      const fontSize = e.fontSize ?? FONT_SIZE;
      const size = textSize(e.text.split('\n'), fontSize);
      const align = e.align ?? 'left';
      return base('text', {
        ...style,
        ...TEXT_FIELDS,
        ...size,
        x: e.x - { left: 0, center: size.width / 2, right: size.width }[align],
        y: e.y,
        fontSize,
        text: e.text,
        originalText: e.text,
        textAlign: align,
        verticalAlign: 'top',
        containerId: null,
      });
    }
    if ('points' in e) {
      const [origin] = e.points;
      const points = e.points.map((p) => [p.x - origin.x, p.y - origin.y]);
      const span = (i: number) => Math.max(...points.map((p) => p[i])) - Math.min(...points.map((p) => p[i]));
      return base(e.type, {
        ...style,
        x: origin.x,
        y: origin.y,
        width: span(0),
        height: span(1),
        points,
        lastCommittedPoint: null,
        startBinding: null,
        endBinding: null,
        startArrowhead: null,
        endArrowhead: e.type === 'arrow' ? 'arrow' : null,
        ...(e.type === 'arrow' ? { elbowed: false } : {}),
        roundness: e.rounded ? { type: 2 } : null,
      });
    }
    return base(e.type, {
      ...style,
      x: e.x,
      y: e.y,
      width: e.width,
      height: e.height,
      roundness: e.rounded && e.type !== 'ellipse' ? { type: e.type === 'rectangle' ? 3 : 2 } : null,
    });
  }) as BoardElement[];

  const shift = shiftFor(draft, made, options.place ?? 'below');
  for (const e of made) Object.assign(e, { x: e.x + shift.x, y: e.y + shift.y });
  const box = bounds(made)!;
  // Drawn wholly inside a frame, it belongs to it.
  const corners = [{ x: box.minX, y: box.minY }, { x: box.maxX, y: box.maxY }].map((p) => frameAt(draft, p));
  const frameId = corners[0] === corners[1] ? corners[0] : null;

  const warnings: string[] = [];
  made.forEach((e, i) => {
    draft.add({ ...e, frameId, index: draft.nextIndex() });
    const item = input[i];
    const text = 'text' in item ? item.text : undefined;
    if (!text || e.type === 'text') return;
    setLabel(draft, e.id, text, center(e));
    const width = maxTextWidth(e, FONT_SIZE);
    const needed = textSize(wrap(text, FONT_SIZE, width), FONT_SIZE);
    // The text area of an ellipse and a diamond is as narrow in height.
    const height = e.type === 'rectangle' ? e.height : e.type === 'ellipse' ? e.height / Math.SQRT2 : e.height / 2;
    if (needed.height > height || needed.width > Math.max(width, 0)) {
      warnings.push(`"${text.replace(/\s+/g, ' ').slice(0, 40)}" does not fit in its ${e.type} (${e.id}): make it larger, or add the text as an element of its own with a smaller fontSize.`);
    }
  });
  return { changed: draft.changed, ids: made.map((e) => e.id), drawing, bounds: rounded(box), warnings };
}
