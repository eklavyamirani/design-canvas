import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { bounds, boundTo, isConnector, type BoardElement } from '../../shared/board.ts';
import * as Board from '../src/board.ts';
import { updateDiagram } from '../src/diagram.ts';
import { attachPoint, focusOf } from '../src/geometry.ts';
import { importExcalidraw } from '../src/import.ts';
import { Scene } from './scene.ts';

const FIXTURE = readFileSync(new URL('fixtures/macropad-wiring.excalidraw', import.meta.url), 'utf8');
const original = JSON.parse(FIXTURE).elements as BoardElement[];
const file = (elements: object[], type = 'excalidraw') => JSON.stringify({ type, version: 2, elements });
const box = { type: 'rectangle', x: 0, y: 0, width: 100, height: 50 };

describe('importing an Excalidraw file', () => {
  const imported = () => {
    const scene = new Scene();
    scene.apply(Board.addNote(scene.list, { text: 'Note' }).changed);
    scene.draw({ nodes: [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }], edges: [{ from: 'a', to: 'b' }] });
    const before = structuredClone(scene.live);
    const result = importExcalidraw(scene.list, FIXTURE);
    // Scene.check() makes sure that every binding and boundElements resolves.
    scene.apply(result.changed);
    return { scene, before, result };
  };

  it('adds everything in it, and changes nothing that was there', () => {
    const { scene, before, result } = imported();
    assert.deepEqual(result.counts, { text: 26, rectangle: 21, arrow: 13, ellipse: 130, line: 4 });
    assert.deepEqual(result.warnings, []);
    assert.equal(result.changed.length, original.length);
    for (const e of before) assert.deepEqual(scene.elements.get(e.id), e);
    assert.ok(result.bounds.y > bounds(before)!.maxY);

    // In the file's order, each as it was but for ids and place.
    const old = new Set(original.map((e) => e.id));
    const groups = new Set<string>();
    const shift = [result.changed[0].x - original[0].x, result.changed[0].y - original[0].y];
    result.changed.forEach((e, i) => {
      const was = original[i];
      assert.equal(old.has(e.id), false);
      for (const k of ['type', 'width', 'height', 'strokeColor', 'backgroundColor', 'strokeStyle', 'strokeWidth', 'roughness', 'text', 'fontSize', 'fontFamily', 'points', 'endArrowhead'] as const) {
        assert.deepEqual(e[k], was[k], `${was.id} ${k}`);
      }
      assert.ok(Math.abs(e.x - was.x - shift[0]) < 1e-6 && Math.abs(e.y - was.y - shift[1]) < 1e-6);
      assert.equal(e.groupIds!.length, was.groupIds!.length);
      for (const g of e.groupIds!) groups.add(g);
      if (i > 0) assert.ok((e.index as string) > (result.changed[i - 1].index as string));
    });
    assert.equal(groups.size, 1);
    assert.equal(groups.has('mp-closeup'), false);
    assert.equal(JSON.stringify(result.changed).includes('mp-'), false, 'no id of the file is left anywhere');
  });

  it('keeps every wire attached, at the same place, in the same color', () => {
    const { result } = imported();
    const byId = new Map(result.changed.map((e) => [e.id, e]));
    const wires = result.changed.filter(isConnector);
    const colors = wires.map((w) => `${w.strokeColor} ${w.strokeStyle}`);
    assert.deepEqual([colors.filter((c) => c === '#1971c2 solid').length, colors.filter((c) => c === '#2f9e44 solid').length, colors.filter((c) => c === '#e8590c dashed').length], [6, 4, 3]);
    let offCenter = 0;
    for (const w of wires) {
      const [start, end] = [byId.get(boundTo(w, 'start')!)!, byId.get(boundTo(w, 'end')!)!];
      const [a, b] = [{ x: w.x, y: w.y }, { x: w.x + w.points![1][0], y: w.y + w.points![1][1] }];
      for (const [end_, shape, next, tip] of [['startBinding', start, b, a], ['endBinding', end, a, b]] as const) {
        const binding = w[end_] as { focus: number; gap: number };
        assert.deepEqual(Object.keys(binding).sort(), ['elementId', 'focus', 'gap']);
        assert.equal(binding.focus, focusOf(shape, next, tip));
        if (Math.abs(tip.y - (shape.y + shape.height / 2)) > 1) {
          offCenter++;
          assert.notEqual(binding.focus, 0, 'or the editor would move it to the center');
        }
      }
      assert.equal(attachPoint(start, b).y, w.y);
    }
    assert.equal(offCenter, 10);
  });

  it("keeps a wire's place on a shape that Claude moves", () => {
    const { scene, result } = imported();
    const rail = result.changed.find((e) => e.width === 88 && e.height === 568)!;
    const wires = scene.live.filter((e) => isConnector(e) && boundTo(e, 'end') === rail.id);
    const ends = () => wires.map((w) => scene.ends(w.id).end);
    const before = ends();
    scene.apply(updateDiagram(scene.list, [{ id: rail.id, x: rail.x + 50, y: rail.y + 20 }]));
    ends().forEach(([x, y], i) => assert.ok(Math.abs(x - before[i][0] - 50) < 1e-6 && Math.abs(y - before[i][1] - 20) < 1e-6));
  });

  it('can be done twice', () => {
    const { scene, result } = imported();
    const again = importExcalidraw(scene.list, FIXTURE, 'right');
    const ids = new Set(scene.live.map((e) => e.id));
    assert.ok(again.changed.every((e) => !ids.has(e.id)));
    scene.apply(again.changed);
    assert.deepEqual(scene.summary.drawings.map((d) => d.notListed), [scene.summary.drawings[0].notListed, scene.summary.drawings[0].notListed]);
    assert.equal(scene.summary.drawings.length, 2);
    assert.ok(again.bounds.x > result.bounds.x + result.bounds.width);
  });

  it('takes only what it knows, and says what it left out', () => {
    const { changed, counts, warnings } = importExcalidraw([], file([
      { ...box, id: 'a', link: 'javascript:alert(1)', customData: { sticky: true, by: 'x', evil: 1 }, onclick: 'x', strokeColor: 'url(#x)', version: 900, index: 'zz', boundElements: [{ type: 'arrow', id: 'gone' }], frameId: 'gone' },
      { ...box, id: 'b', link: 'https://example.com/x', customData: { evil: 1 }, isDeleted: false },
      { ...box, id: 'c', isDeleted: true },
      { ...box, id: 'd', type: 'embeddable', link: 'https://example.com' },
      { ...box, id: 'e', type: 'iframe' },
      { ...box, id: 'f', type: 'image', fileId: 'x' },
      { ...box, id: 'g', type: 'text', text: 'loose', containerId: 'c' },
      { id: 'h', type: 'arrow', x: 0, y: 0, points: [[5, 5], [100, 5]], startBinding: { elementId: 'f', focus: 0, gap: 1 }, endBinding: { elementId: 'b', focus: 0, gap: 0 } },
      { id: 'i', type: 'line', x: 0, y: 0, points: [[0, 0]] },
    ], 'excalidraw/clipboard'));
    assert.deepEqual(counts, { rectangle: 2, text: 1, arrow: 1 });
    const [a, b, text, arrow] = changed;
    assert.deepEqual([a.link, a.customData, a.strokeColor, a.version, a.boundElements, a.frameId, 'onclick' in a], [null, { sticky: true }, '#1e1e1e', 1, null, null, false]);
    assert.deepEqual([b.link, b.customData, b.boundElements], ['https://example.com/x', undefined, [{ type: 'arrow', id: arrow.id }]]);
    assert.equal(text.containerId, null);
    assert.deepEqual([arrow.startBinding, arrow.x, arrow.y, arrow.points, (arrow.endBinding as { gap: number }).gap], [null, 5, 5, [[0, 0], [95, 0]], 1]);
    for (const what of ['embeddable', 'iframe', 'image', 'link', 'line with nothing']) assert.ok(warnings.some((w) => w.includes(what)), what);
  });

  it('refuses what is not an Excalidraw drawing', () => {
    const wrong: [string, RegExp][] = [
      ['{"type": "excalidraw", "elem', /not valid JSON/],
      ['[]', /not an Excalidraw drawing/],
      ['null', /not an Excalidraw drawing/],
      [JSON.stringify({ type: 'excalidrawlib', libraryItems: [] }), /not an Excalidraw drawing/],
      [file([]), /Nothing in the file/],
      [file([{ ...box, type: 'image' }]), /Nothing in the file.*image/],
      [file([{ ...box, x: 'left' }]), /Element 0.*no usable x/],
      [file([box, { ...box, type: 'line', points: [[0, 0], [1, null]] }]), /Element 1.*no usable points/],
      [file([null as never]), /Element 0/],
    ];
    for (const [content, message] of wrong) assert.throws(() => importExcalidraw([], content), (e: Error) => e instanceof Board.BoardError && message.test(e.message), content.slice(0, 80));
  });
});
