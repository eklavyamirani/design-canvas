import { bounds, contains, isSticky, stickyGroup, stickyParts, type BoardElement } from '../../shared/board.ts';

// Handwriting on a sticky note: a stroke drawn mostly on a note joins the
// note's group, so it moves, copies and deletes with it (shared/board.ts).
// A note that has no group yet (made before notes had one) gets one, with its
// text. Returns the changes by element id; the caller applies them.

// Share of a stroke's points that must be on the note, or just past its
// edge: handwriting often runs over it.
const ON_NOTE = 0.6;
const EDGE = 24;

function share(stroke: BoardElement, note: BoardElement): number {
  const points = stroke.points ?? [];
  if (points.length === 0) return 0;
  const around = { ...note, x: note.x - EDGE, y: note.y - EDGE, width: note.width + 2 * EDGE, height: note.height + 2 * EDGE };
  let inside = 0;
  for (const [px, py] of points) if (contains(around, stroke.x + px, stroke.y + py)) inside++;
  return inside / points.length;
}

export function attachInk(
  scene: readonly BoardElement[],
  strokes: readonly BoardElement[],
  newGroupId: () => string = () => Math.random().toString(36).slice(2, 12),
): Map<string, Partial<BoardElement>> {
  const changes = new Map<string, Partial<BoardElement>>();
  // Topmost first, as they are drawn.
  const notes = scene
    .filter(isSticky)
    .sort((a, b) => (String(a.index ?? '') < String(b.index ?? '') ? 1 : -1));
  if (notes.length === 0) return changes;
  const groups = new Map<string, string>();
  for (const stroke of strokes) {
    if (stroke.type !== 'freedraw' || stroke.isDeleted || (stroke.groupIds?.length ?? 0) > 0) continue;
    const box = bounds([stroke]);
    if (!box) continue;
    const note = notes.find(
      (n) => contains(n, (box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2) && share(stroke, n) >= ON_NOTE,
    );
    if (!note) continue;
    let group = groups.get(note.id) ?? stickyGroup(note);
    if (!group) {
      group = newGroupId();
      for (const part of stickyParts(note, scene)) {
        changes.set(part.id, { groupIds: [group, ...(part.groupIds ?? [])] });
      }
    }
    groups.set(note.id, group);
    changes.set(stroke.id, { groupIds: [group], frameId: note.frameId ?? null });
  }
  return changes;
}
