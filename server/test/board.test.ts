import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSticky, stickyParts, summarize, type BoardElement } from '../../shared/board.ts';
import type { SyncedElement } from '../../shared/protocol.ts';
import { wins } from '../../shared/protocol.ts';
import * as Board from '../src/board.ts';
import { updateDiagram } from '../src/diagram.ts';
import { addElements } from '../src/drawing.ts';
import { toPng, toSvg } from '../src/render.ts';
import { attachInk } from '../../src/board/ink.ts';

// A scene as Room keeps it: the latest of each element.
class Scene {
  elements = new Map<string, BoardElement>();
  apply(changed: BoardElement[]): void {
    for (const e of changed) {
      const current = this.elements.get(e.id);
      assert.ok(wins(e, current), `edit of ${e.id} must win over the current element`);
      this.elements.set(e.id, e);
    }
  }
  get list(): SyncedElement[] {
    return [...this.elements.values()] as unknown as SyncedElement[];
  }
  get board(): BoardElement[] {
    return [...this.elements.values()];
  }
}

function stroke(id: string, x: number, y: number, points: [number, number][]): BoardElement {
  return { id, type: 'freedraw', x, y, width: 0, height: 0, version: 1, versionNonce: 1, points, pressures: [], simulatePressure: true, strokeWidth: 2, index: 'z0' };
}

describe('board edits', () => {
  it('builds a Kanban board and keeps notes in order per column', () => {
    const scene = new Scene();
    scene.apply(Board.addTitle(scene.list, 'Trip'));
    scene.apply(Board.addColumns(scene.list, ['To do', 'Doing', 'Done']));
    const a = Board.addNote(scene.list, { text: 'Book flights', column: 'to do' });
    scene.apply(a.changed);
    const b = Board.addNote(scene.list, { text: 'Pack', column: 'To do', color: 'pink' });
    scene.apply(b.changed);
    scene.apply(Board.addNote(scene.list, { text: 'Loose idea' }).changed);

    const summary = summarize(scene.board);
    assert.deepEqual(summary.columns.map((c) => c.name), ['To do', 'Doing', 'Done']);
    assert.deepEqual(summary.columns[0].notes.map((n) => n.text), ['Book flights', 'Pack']);
    assert.equal(summary.columns[0].notes[1].color, 'pink');
    assert.deepEqual(summary.notes.map((n) => n.text), ['Loose idea']);
    assert.deepEqual(summary.texts.map((t) => t.text), ['Trip']);

    // Indices increase, so new elements are drawn on top, and are unique.
    const indices = scene.board.map((e) => e.index as string);
    assert.equal(new Set(indices).size, indices.length);

    // Moving a card takes its text along and puts it at the end of the column.
    scene.apply(Board.moveNote(scene.list, a.created.id, 'Done'));
    const moved = summarize(scene.board);
    assert.deepEqual(moved.columns[0].notes.map((n) => n.text), ['Pack']);
    assert.deepEqual(moved.columns[2].notes.map((n) => n.text), ['Book flights']);
    const note = scene.elements.get(a.created.id)!;
    const text = scene.board.find((e) => e.containerId === note.id)!;
    assert.equal(text.x, note.x + 12);
    assert.equal(text.frameId, note.frameId);
  });

  it('keeps its title whatever order it is loaded in, and whatever else is written', () => {
    const scene = new Scene();
    const loose = (text: string) => addElements(scene.list, [{ type: 'text', x: 0, y: -500, text }]).changed;
    // Even below a text that was there before it.
    scene.apply(loose('Scribble'));
    assert.equal(summarize(scene.board).title, 'Scribble', 'an older board: the first text by index');
    scene.apply(loose('Later'));
    assert.equal(summarize(scene.board.reverse()).title, 'Scribble');
    scene.apply(Board.addTitle(scene.list, 'Trip'));
    assert.equal(summarize(scene.board).title, 'Trip');
    assert.equal(summarize(scene.board.reverse()).title, 'Trip');
    assert.deepEqual(summarize(scene.board.reverse()), summarize(scene.board));

    // Renamed, it is still the title.
    const title = scene.board.find((e) => e.text === 'Trip')!;
    scene.apply(updateDiagram(scene.list, [{ id: title.id, text: 'Trip to Oslo' }]));
    assert.equal(summarize(scene.board.reverse()).title, 'Trip to Oslo');
    assert.equal(summarize([]).title, null);
  });

  it('edits text and color, and deletes a note with its parts', () => {
    const scene = new Scene();
    const { created, changed } = Board.addNote(scene.list, { text: 'one' });
    scene.apply(changed);
    scene.apply(Board.updateNote(scene.list, created.id, { text: 'a much longer note '.repeat(12), color: 'blue' }));
    const note = scene.elements.get(created.id)!;
    assert.ok(note.height > 100, 'the note grows with its text');
    assert.equal(summarize(scene.board).notes[0].color, 'blue');

    scene.apply(Board.updateNote(scene.list, created.id, { text: '' }));
    assert.equal(summarize(scene.board).notes[0].text, '');

    scene.apply(Board.deleteNote(scene.list, created.id));
    assert.equal(scene.board.filter((e) => !e.isDeleted).length, 0);
  });

  it('names columns that exist when one is not found', () => {
    const scene = new Scene();
    scene.apply(Board.addColumns(scene.list, ['Backlog']));
    assert.throws(() => Board.addNote(scene.list, { text: 'x', column: 'Nope' }), /Columns: Backlog/);
    assert.throws(() => Board.moveNote(scene.list, 'missing', 'Backlog'), /No sticky note/);
  });
});

describe('handwriting on notes', () => {
  it('a stroke drawn on a note joins its group and moves with it', () => {
    const scene = new Scene();
    const { created, changed } = Board.addNote(scene.list, { text: '' });
    scene.apply(changed);
    scene.apply(Board.addColumns(scene.list, ['Later']));
    const note = scene.elements.get(created.id)!;
    const ink = stroke('ink', note.x + 20, note.y + 20, [[0, 0], [40, 10], [80, 30]]);
    const elsewhere = stroke('elsewhere', note.x + 500, note.y, [[0, 0], [10, 10]]);
    scene.elements.set(ink.id, ink);
    scene.elements.set(elsewhere.id, elsewhere);

    const changes = attachInk(scene.board, [ink, elsewhere]);
    assert.deepEqual([...changes.keys()], ['ink']);
    scene.elements.set('ink', { ...ink, ...changes.get('ink'), version: 2 });

    assert.deepEqual(stickyParts(note, scene.board).map((e) => e.id).sort(), [note.id, 'ink'].sort());
    assert.equal(summarize(scene.board).notes[0].handwritingStrokes, 1);
    assert.equal(summarize(scene.board).looseStrokes, 1);

    scene.apply(Board.moveNote(scene.list, note.id, 'Later'));
    const movedInk = scene.elements.get('ink')!;
    const movedNote = scene.elements.get(note.id)!;
    assert.equal(movedInk.x - movedNote.x, 20);
    assert.equal(movedInk.frameId, movedNote.frameId);
  });

  it('gives a note made without a group one, with its text', () => {
    const note: BoardElement = { id: 'n', type: 'rectangle', x: 0, y: 0, width: 200, height: 200, version: 1, versionNonce: 1, customData: { sticky: true }, groupIds: [], boundElements: [{ id: 't', type: 'text' }] };
    const text: BoardElement = { id: 't', type: 'text', x: 10, y: 10, width: 100, height: 20, version: 1, versionNonce: 1, containerId: 'n', text: 'hi' };
    const ink = stroke('s', 50, 50, [[0, 0], [20, 20]]);
    assert.ok(isSticky(note));
    const changes = attachInk([note, text, ink], [ink], () => 'g1');
    assert.deepEqual(changes.get('n'), { groupIds: ['g1'] });
    assert.deepEqual(changes.get('t'), { groupIds: ['g1'] });
    assert.deepEqual(changes.get('s'), { groupIds: ['g1'], frameId: null });
  });
});

describe('pictures for Claude', () => {
  it('draws notes and strokes, and renders a PNG', async () => {
    const scene = new Scene();
    const { created, changed } = Board.addNote(scene.list, { text: 'typed' });
    scene.apply(changed);
    const note = scene.elements.get(created.id)!;
    scene.elements.set('ink', { ...stroke('ink', note.x + 20, note.y + 20, [[0, 0], [60, 0], [60, 60]]), groupIds: note.groupIds });
    const drawn = toSvg(scene.board)!;
    assert.match(drawn.svg, /<rect[^>]+fill="#ffec99"/);
    assert.match(drawn.svg, /<path[^>]+d="M /);
    const png = await toPng(scene.board);
    assert.ok(png && png.subarray(1, 4).toString() === 'PNG');
  });
});
