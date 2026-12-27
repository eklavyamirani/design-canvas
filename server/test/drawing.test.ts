import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bounds } from '../../shared/board.ts';
import * as Board from '../src/board.ts';
import { deleteFromDiagram, updateDiagram } from '../src/diagram.ts';
import { addElements, type ElementInput } from '../src/drawing.ts';
import { Scene } from './scene.ts';

const holes = (n: number): ElementInput[] =>
  Array.from({ length: n }, (_, i) => ({ type: 'ellipse', x: (i % 10) * 14, y: Math.floor(i / 10) * 14, width: 8, height: 8, fill: '#ffffff', stroke: '#868e96', strokeWidth: 1 }));

describe('free drawing', () => {
  it('puts elements where they are given, in order, with their style', () => {
    const scene = new Scene();
    const { changed, ids, warnings } = addElements(scene.list, [
      { type: 'rectangle', x: 10, y: 20, width: 200, height: 80, text: 'Chip', fill: 'green', stroke: 'green', rounded: true, opacity: 60 },
      { type: 'line', points: [{ x: 5, y: 5 }, { x: -20, y: 40 }], stroke: 'red', strokeStyle: 'dashed', strokeWidth: 4 },
      { type: 'arrow', points: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }], rounded: true },
      { type: 'text', x: 100, y: 200, text: 'Middle\nof it', align: 'center', fontSize: 14, stroke: 'blue' },
    ]);
    scene.apply(changed);
    const [chip, line, arrow, text] = ids.map((id) => scene.elements.get(id)!);
    assert.deepEqual([chip.x, chip.y, chip.width, chip.height, chip.opacity, chip.strokeColor, chip.backgroundColor], [10, 20, 200, 80, 60, '#2f9e44', '#b2f2bb']);
    assert.deepEqual([line.x, line.y, line.width, line.height, line.points, line.strokeStyle, line.strokeWidth], [5, 5, 25, 35, [[0, 0], [-25, 35]], 'dashed', 4]);
    assert.deepEqual([arrow.endArrowhead, arrow.startBinding, arrow.roundness], ['arrow', null, { type: 2 }]);
    assert.ok(Math.abs(text.x + text.width / 2 - 100) < 1 && text.fontSize === 14);
    const label = scene.label(chip.id)!;
    assert.ok(Math.abs(label.y + label.height / 2 - 60) < 1);
    // Later ones are on top; a label is right above its shape.
    const order = [chip, label, line, arrow, text].map((e) => e.index as string);
    assert.deepEqual(order, [...order].sort());
    assert.deepEqual(warnings, []);
    assert.match(addElements([], [{ type: 'ellipse', x: 0, y: 0, width: 30, height: 20, text: 'Far too long' }]).warnings[0], /does not fit/);
  });

  it('goes clear of the board as a whole, unless told where', () => {
    const scene = new Scene();
    scene.apply(Board.addNote(scene.list, { text: 'here' }).changed);
    const there = bounds(scene.live)!;
    const shapes: ElementInput[] = [{ type: 'rectangle', x: 500, y: -90, width: 50, height: 50 }, { type: 'rectangle', x: 600, y: 0, width: 50, height: 50 }];
    const put = (place?: 'absolute' | 'below' | 'right') => addElements(scene.list, shapes, { place });
    assert.equal(put().bounds.y, there.maxY + 60);
    assert.equal(put('right').bounds.x, there.maxX + 60);
    assert.deepEqual(put('absolute').bounds, { x: 500, y: -90, width: 150, height: 140 });
    const [a, b] = put().changed;
    assert.deepEqual([b.x - a.x, b.y - a.y], [100, 90]);
  });

  it('is one drawing with group: listed, not piece by piece, and deleted as one', () => {
    const scene = new Scene();
    const note = Board.addNote(scene.list, { text: 'stays' });
    scene.apply(note.changed);
    const { changed, drawing } = addElements(scene.list, [...holes(100), { type: 'rectangle', x: 0, y: 200, width: 120, height: 60, text: 'Button' }], { group: true });
    scene.apply(changed);
    const { drawings, shapes } = scene.summary;
    assert.deepEqual(drawings.map((d) => [d.id, d.elements, d.notListed]), [[drawing, { ellipse: 100, rectangle: 1, text: 1 }, 100]]);
    assert.deepEqual(shapes.map((s) => [s.text, s.drawing]), [['Button', drawing]]);

    scene.apply(deleteFromDiagram(scene.list, [drawing!, shapes[0].id]));
    assert.deepEqual(scene.live.map((e) => e.id).sort(), note.changed.map((e) => e.id).sort());
    assert.throws(() => deleteFromDiagram(scene.list, [note.created.groupIds![0]]), /delete_note/);
  });

  it('lists lines, which can be recolored and deleted', () => {
    const scene = new Scene();
    const { changed, ids } = addElements(scene.list, [{ type: 'line', points: [{ x: 0, y: 10 }, { x: 40, y: 0 }], stroke: 'blue' }]);
    scene.apply(changed);
    assert.deepEqual(scene.summary.lines, [{ id: ids[0], points: 2, color: 'blue', style: 'solid', x: 0, y: 0, width: 40, height: 10 }]);
    assert.equal(scene.summary.otherElements, 0);
    scene.apply(updateDiagram(scene.list, [{ id: ids[0], color: 'red', style: 'dotted' }]));
    assert.partialDeepStrictEqual(scene.summary.lines[0], { color: 'red', style: 'dotted' });
    assert.throws(() => updateDiagram(scene.list, [{ id: ids[0], text: 'x' }]), /a line: it has no text/);
    scene.apply(deleteFromDiagram(scene.list, ids));
    assert.deepEqual(scene.live, []);
  });
});
