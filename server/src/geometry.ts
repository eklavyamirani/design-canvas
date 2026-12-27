import type { BoardElement } from '../../shared/board.ts';

// Where lines meet shapes, for connectors (diagram.ts).

export type Point = { x: number; y: number };

// Between an arrow's tip and the shape, as Excalidraw leaves it.
export const GAP = 5;

export const center = (e: BoardElement): Point => ({ x: e.x + e.width / 2, y: e.y + e.height / 2 });

// A point as seen from a shape's center, with the shape's rotation undone.
function local(shape: BoardElement, p: Point): Point {
  const c = center(shape);
  const angle = -Number(shape.angle ?? 0);
  const [x, y] = [p.x - c.x, p.y - c.y];
  return { x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle) };
}

// Where the line from a shape's center towards a point leaves the shape.
export function edgePoint(shape: BoardElement, towards: Point): Point {
  const c = center(shape);
  const { x: dx, y: dy } = local(shape, towards);
  const length = Math.hypot(dx, dy);
  if (length === 0) return c;
  const [a, b] = [shape.width / 2, shape.height / 2];
  let t: number;
  if (shape.type === 'ellipse') t = 1 / Math.hypot(dx / (a + GAP), dy / (b + GAP));
  else if (shape.type === 'diamond') t = 1 / (Math.abs(dx) / a + Math.abs(dy) / b) + GAP / length;
  else t = Math.min((a + GAP) / Math.abs(dx), (b + GAP) / Math.abs(dy));
  return { x: c.x + (towards.x - c.x) * t, y: c.y + (towards.y - c.y) * t };
}

// Where a line from a waypoint meets a shape: straight across or down if the
// waypoint is level with the shape, so wires to a tall chip don't all slant
// towards its middle; towards the center otherwise.
export function attachPoint(shape: BoardElement, waypoint: Point): Point {
  if (shape.angle) return edgePoint(shape, waypoint);
  const c = center(shape);
  const [dx, dy] = [waypoint.x - c.x, waypoint.y - c.y];
  const [a, b] = [shape.width / 2, shape.height / 2];
  // Half the shape's extent along one axis, at an offset along the other.
  const reach = (half: number, offset: number, halfOther: number) => {
    const share = Math.abs(offset) / halfOther;
    if (shape.type === 'ellipse') return half * Math.sqrt(1 - share ** 2);
    return shape.type === 'diamond' ? half * (1 - share) : half;
  };
  if (Math.abs(dy) < b && Math.abs(dx) > a) return { x: c.x + Math.sign(dx) * (reach(a, dy, b) + GAP), y: waypoint.y };
  if (Math.abs(dx) < a && Math.abs(dy) > b) return { x: waypoint.x, y: c.y + Math.sign(dy) * (reach(b, dx, a) + GAP) };
  return edgePoint(shape, waypoint);
}

// The focus of an arrow's binding, from where the arrow runs: Excalidraw's
// determineFocusDistance. When a shape is dragged, the editor aims its arrows
// by focus alone (0 is the center), so one that doesn't match the route makes
// them jump. `next` is the arrow's point next to its tip.
export function focusOf(shape: BoardElement, next: Point, tip: Point): number {
  const [a, b] = [local(shape, next), local(shape, tip)];
  const [dx, dy] = [a.x - b.x, a.y - b.y];
  const length = Math.hypot(dx, dy);
  if (length === 0 || !shape.width || !shape.height) return 0;
  const reach = (2 * Math.max(shape.width, shape.height)) / length;
  const [w, h] = [shape.width / 2, shape.height / 2];
  // The lines through opposite corners.
  const axes = shape.type === 'diamond' ? [[0, h], [w, 0]] : [[w, h], [w, -h]];
  const distances: number[] = [];
  for (const [ux, uy] of axes) {
    const cross = dx * uy - dy * ux;
    if (cross === 0) continue;
    // Tip + t * (next - tip) = s * corner; the tip looks both ways from next.
    const t = (ux * b.y - uy * b.x) / cross;
    const s = (dx * b.y - dy * b.x) / cross;
    if (t >= -reach && t <= reach && Math.abs(s) <= 4) distances.push(Math.abs(s));
  }
  if (distances.length === 0) return 0;
  const side = Math.sign(dx * b.y - dy * b.x);
  // Off by a hair (0.03 px at most on a 500 px shape). Exactly, a level arrow
  // lies along an edge that Excalidraw tests it against to choose the corner to
  // aim at (determineFocusPoint), and rounding can then choose the far side.
  const focus = side * Math.min(...distances) * 1.0001;
  return Math.abs(focus) < 1e-6 ? 0 : focus;
}

// The straight pieces of an arrow, its curves in short ones.
export function outline(points: Point[], curved: boolean): Point[] {
  if (!curved || points.length < 3) return points;
  const steps = 12;
  const out = [points[0]];
  for (let i = 0; i < points.length - 1; i++) {
    const [p0, p1, p2, p3] = [points[i - 1] ?? points[i], points[i], points[i + 1], points[i + 2] ?? points[i + 1]];
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      // Catmull-Rom, as rough.js draws curves.
      const at = (k: 'x' | 'y') =>
        (2 * p1[k] + (p2[k] - p0[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t ** 2 + (3 * p1[k] - p0[k] - 3 * p2[k] + p3[k]) * t ** 3) / 2;
      out.push({ x: at('x'), y: at('y') });
    }
  }
  return out;
}

// Whether a segment enters the square from -1 to 1 (Liang-Barsky).
function entersSquare(p: Point, q: Point): boolean {
  let [from, to] = [0, 1];
  for (const k of ['x', 'y'] as const) {
    const d = q[k] - p[k];
    if (d === 0) {
      if (Math.abs(p[k]) >= 1) return false;
      continue;
    }
    const [t1, t2] = [(-1 - p[k]) / d, (1 - p[k]) / d];
    from = Math.max(from, Math.min(t1, t2));
    to = Math.min(to, Math.max(t1, t2));
  }
  return from < to;
}

// Whether a line runs through a shape. Touching its outline doesn't count.
export function crosses(shape: BoardElement, line: Point[]): boolean {
  const [a, b] = [shape.width / 2 - 1, shape.height / 2 - 1];
  if (a <= 0 || b <= 0) return false;
  const scaled = line.map((p) => {
    const { x, y } = local(shape, p);
    return { x: x / a, y: y / b };
  });
  for (let i = 1; i < scaled.length; i++) {
    const [p, q] = [scaled[i - 1], scaled[i]];
    if (shape.type === 'ellipse') {
      const [dx, dy] = [q.x - p.x, q.y - p.y];
      const t = Math.max(0, Math.min(1, -(p.x * dx + p.y * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(p.x + t * dx, p.y + t * dy) < 1) return true;
    } else if (shape.type === 'diamond') {
      // A diamond is a square on its corner.
      const turn = ({ x, y }: Point) => ({ x: x + y, y: x - y });
      if (entersSquare(turn(p), turn(q))) return true;
    } else if (entersSquare(p, q)) return true;
  }
  return false;
}
