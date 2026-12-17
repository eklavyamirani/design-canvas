import { useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { CaptureUpdateAction, convertToExcalidrawElements, newElementWith } from '@excalidraw/excalidraw';
import type { ExcalidrawElement, ExcalidrawFrameLikeElement } from '@excalidraw/excalidraw/element/types';
import type { AppState, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { COLUMN, isColumn, isSticky, STICKY, STICKY_COLORS, type BoardElement } from '../../shared/board';
import { attachInk } from './ink';

// Sticky notes, Kanban columns and the Apple Pencil, on top of Excalidraw
// (shared/board.ts has the model):
//
// - Sticky: adds a note in the middle of the view, or at the end of the
//   selected column. Double-click (or Enter) to type on it, or write on it.
// - Columns: adds To do / Doing / Done, or one more column next to them.
// - The Pencil draws, a finger selects and moves. Excalidraw's pen mode (on
//   once it sees a pen) already keeps a finger from drawing; here the
//   Pencil also switches the selection or hand tool to the pen before its
//   stroke starts, and a finger switches back. Other tools (eraser, shapes)
//   are left alone. A mouse is unaffected.
// - A stroke drawn on a note joins the note's group, so it moves with it.

const asBoard = (elements: readonly ExcalidrawElement[]) => elements as unknown as readonly BoardElement[];

function newGroupId(): string {
  return Math.random().toString(36).slice(2, 12);
}

function viewCenter(state: AppState): { x: number; y: number } {
  return {
    x: -state.scrollX + state.width / 2 / state.zoom.value,
    y: -state.scrollY + state.height / 2 / state.zoom.value,
  };
}

function selected(api: ExcalidrawImperativeAPI): ExcalidrawElement[] {
  const ids = api.getAppState().selectedElementIds;
  return api.getSceneElements().filter((e) => ids[e.id]);
}

export function addSticky(api: ExcalidrawImperativeAPI): void {
  const state = api.getAppState();
  const scene = api.getSceneElements();
  const pick = selected(api);
  // The selected column, or the column of the selected note.
  const column =
    pick.find((e) => isColumn(e as unknown as BoardElement)) ??
    (pick[0]?.frameId ? scene.find((e) => e.id === pick[0].frameId) : undefined);

  let at: { x: number; y: number };
  if (column) {
    const notes = asBoard(scene).filter((e) => isSticky(e) && e.frameId === column.id);
    const bottom = notes.reduce((y, n) => Math.max(y, n.y + n.height), column.y + COLUMN.padding - COLUMN.noteGap);
    at = { x: column.x + (column.width - STICKY.width) / 2, y: bottom + COLUMN.noteGap };
  } else {
    const c = viewCenter(state);
    at = { x: c.x - STICKY.width / 2, y: c.y - STICKY.height / 2 };
  }

  const [note] = convertToExcalidrawElements([
    {
      type: 'rectangle',
      x: at.x,
      y: at.y,
      width: STICKY.width,
      height: STICKY.height,
      backgroundColor: STICKY_COLORS.yellow,
      strokeColor: 'transparent',
      fillStyle: 'solid',
      roughness: 0,
      roundness: { type: 3 },
      groupIds: [newGroupId()],
      frameId: column?.id ?? null,
      customData: { sticky: true },
    },
  ]);
  const elements: ExcalidrawElement[] = [...api.getSceneElementsIncludingDeleted(), note];
  // A column grows to hold the new note.
  if (column && at.y + STICKY.height + COLUMN.padding > column.y + column.height) {
    const i = elements.findIndex((e) => e.id === column.id);
    elements[i] = newElementWith(column as ExcalidrawFrameLikeElement, {
      height: at.y + STICKY.height + COLUMN.padding - column.y,
    });
  }
  api.updateScene({
    elements,
    appState: { selectedElementIds: { [note.id]: true }, selectedGroupIds: {}, editingGroupId: null },
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  api.setActiveTool({ type: 'selection' });
}

export function addColumns(api: ExcalidrawImperativeAPI): void {
  const scene = api.getSceneElements();
  const columns = scene.filter((e) => isColumn(e as unknown as BoardElement));
  let names: string[];
  let x: number;
  let y: number;
  let height: number = COLUMN.height;
  if (columns.length) {
    names = ['New column'];
    x = Math.max(...columns.map((c) => c.x + c.width)) + COLUMN.gap;
    y = Math.min(...columns.map((c) => c.y));
    height = Math.max(...columns.map((c) => c.height));
  } else {
    names = ['To do', 'Doing', 'Done'];
    const c = viewCenter(api.getAppState());
    x = c.x - (names.length * (COLUMN.width + COLUMN.gap) - COLUMN.gap) / 2;
    y = c.y - COLUMN.height / 2;
  }
  const frames = convertToExcalidrawElements(
    names.map((name, i) => ({
      type: 'frame' as const,
      children: [],
      name,
      x: x + i * (COLUMN.width + COLUMN.gap),
      y,
      width: COLUMN.width,
      height,
    })),
  );
  api.updateScene({
    elements: [...api.getSceneElementsIncludingDeleted(), ...frames],
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  api.setActiveTool({ type: 'selection' });
  api.scrollToContent(columns.length ? [...columns, ...frames] : frames, { fitToViewport: true, viewportZoomFactor: 0.9, animate: true });
}

// The Pencil switches to the pen, a finger back (see the top of this file).
function usePencil(api: ExcalidrawImperativeAPI | null): void {
  useEffect(() => {
    if (!api) return;
    let switchedByPencil = false;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.excalidraw canvas.interactive')) return;
      const tool = api.getAppState().activeTool.type;
      if (event.pointerType === 'pen' && (tool === 'selection' || tool === 'hand')) {
        // Synchronously, so Excalidraw handles this same event with the pen.
        flushSync(() => api.setActiveTool({ type: 'freedraw' }));
        switchedByPencil = true;
      } else if (event.pointerType === 'touch' && event.isPrimary && switchedByPencil && tool === 'freedraw') {
        flushSync(() => api.setActiveTool({ type: 'selection' }));
        switchedByPencil = false;
      }
    };
    document.addEventListener('pointerdown', onPointerDown, { capture: true });
    return () => document.removeEventListener('pointerdown', onPointerDown, { capture: true });
  }, [api]);
}

// For an editor: its onChange part and its toolbar.
export function useBoard(api: ExcalidrawImperativeAPI | null) {
  usePencil(api);
  // Strokes drawn on this screen, until they are finished: only those are
  // attached, so opening a board never edits it, and a stroke someone else
  // draws is attached by their own editor.
  const drawing = useRef(new Set<string>());

  const onChange = (elements: readonly ExcalidrawElement[], appState: AppState) => {
    if (!api) return;
    const current = appState.newElement;
    if (current?.type === 'freedraw') drawing.current.add(current.id);
    if (drawing.current.size === 0) return;
    const fresh = elements.filter((e) => drawing.current.has(e.id) && e.id !== current?.id);
    if (fresh.length === 0) return;
    for (const e of fresh) drawing.current.delete(e.id);
    const live = fresh.filter((e) => !e.isDeleted);
    if (live.length === 0) return;
    const changed = attachInk(asBoard(api.getSceneElementsIncludingDeleted()), asBoard(live));
    if (changed.size === 0) return;
    let next = api
      .getSceneElementsIncludingDeleted()
      .map((e) => (changed.has(e.id) ? newElementWith(e, changed.get(e.id) as Partial<ExcalidrawElement> as never) : e));
    // Above its note: Excalidraw puts a stroke drawn in a column below the
    // column's other elements, under the note it was written on. The scene
    // re-indexes moved elements itself (replaceAllElements).
    for (const stroke of live) {
      const group = changed.get(stroke.id)?.groupIds?.[0];
      if (!group) continue;
      const moved = next.find((e) => e.id === stroke.id)!;
      next = next.filter((e) => e.id !== stroke.id);
      const inGroup = new Set(next.filter((e) => e.groupIds.includes(group)).map((e) => e.id));
      let last = -1;
      next.forEach((e, i) => {
        if (inGroup.has(e.id) || (e.type === 'text' && e.containerId && inGroup.has(e.containerId))) last = i;
      });
      next.splice(last + 1, 0, moved);
    }
    api.updateScene({
      elements: next,
      // Part of the stroke's own undo step.
      captureUpdate: CaptureUpdateAction.EVENTUALLY,
    });
  };

  const toolbar = api ? <BoardButtons api={api} /> : null;
  return { onChange, toolbar };
}

function BoardButtons({ api }: { api: ExcalidrawImperativeAPI }) {
  const style: React.CSSProperties = {
    font: 'inherit',
    fontSize: '0.8rem',
    padding: '0.45rem 0.7rem',
    borderRadius: '0.5rem',
    border: '1px solid var(--default-border-color, #ddd)',
    background: 'var(--island-bg-color, #fff)',
    color: 'var(--text-primary-color, #1e1e1e)',
    cursor: 'pointer',
    touchAction: 'manipulation',
  };
  return (
    <div style={{ display: 'flex', gap: '0.4rem' }}>
      <button type="button" style={{ ...style, background: STICKY_COLORS.yellow, color: '#1e1e1e' }} title="Add a sticky note (to the selected column, if any)" onClick={() => addSticky(api)}>
        Sticky
      </button>
      <button type="button" style={style} title="Add Kanban columns" onClick={() => addColumns(api)}>
        Columns
      </button>
    </div>
  );
}
