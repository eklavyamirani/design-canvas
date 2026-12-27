import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { boundTo, summarize, type BoardElement } from '../../shared/board.ts';
import { wins, type SyncedElement } from '../../shared/protocol.ts';
import * as Board from '../src/board.ts';
import * as Diagram from '../src/diagram.ts';
import { attachPoint, crosses, focusOf } from '../src/geometry.ts';
import { toPng, toSvg } from '../src/render.ts';
import { maxTextWidth, textWidth, wrap } from '../src/text.ts';

// A scene as Room keeps it, edited the way the MCP tools do (mcp.ts edit()).
class Scene {
  elements = new Map<string, BoardElement>();
  get list(): SyncedElement[] {
    return [...this.elements.values()] as unknown as SyncedElement[];
  }
  get live(): BoardElement[] {
    return [...this.elements.values()].filter((e) => !e.isDeleted);
  }
  get summary() {
    return summarize([...this.elements.values()]);
  }
  apply(changed: BoardElement[]): void {
    const all = Diagram.withConnectors(this.list, changed);
    assert.equal(new Set(all.map((e) => e.id)).size, all.length, 'each element is sent once');
    for (const e of all) {
      assert.ok(wins(e, this.elements.get(e.id)), `edit of ${e.id} must win over the current element`);
      this.elements.set(e.id, e);
    }
    this.check();
  }
  draw(input: Parameters<typeof Diagram.drawDiagram>[1]) {
    const drawn = Diagram.drawDiagram(this.list, input);
    this.apply(drawn.changed);
    return drawn;
  }
  label(id: string): BoardElement | undefined {
    return this.live.find((e) => e.containerId === id);
  }
  ends(id: string): { start: [number, number]; end: [number, number] } {
    const e = this.elements.get(id)!;
    const at = ([x, y]: readonly number[]): [number, number] => [e.x + x, e.y + y];
    return { start: at(e.points![0]), end: at(e.points!.at(-1)!) };
  }
  // What Excalidraw relies on: references go both ways and to live elements.
  private check(): void {
    const byId = new Map(this.live.map((e) => [e.id, e]));
    for (const e of this.live) {
      for (const b of e.boundElements ?? []) assert.ok(byId.has(b.id), `${e.type} refers to a missing ${b.type}`);
      const holders = e.type === 'arrow' ? [boundTo(e, 'start'), boundTo(e, 'end')] : [e.containerId ?? null];
      for (const id of holders) {
        if (id) assert.ok(byId.get(id)?.boundElements?.some((b) => b.id === e.id), `${e.type} is not listed by what it is bound to`);
      }
      if (e.type === 'arrow') assert.deepEqual([...e.points![0]], [0, 0]);
      if (e.frameId) assert.ok(byId.has(e.frameId));
    }
    const indices = this.live.map((e) => e.index as string);
    assert.equal(new Set(indices).size, indices.length);
  }
}

const overlap = (a: BoardElement, b: BoardElement) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

// How far a point is from a rectangle's outline.
function gap(shape: BoardElement, [x, y]: [number, number]): number {
  const dx = Math.max(shape.x - x, 0, x - shape.x - shape.width);
  const dy = Math.max(shape.y - y, 0, y - shape.y - shape.height);
  return Math.hypot(dx, dy);
}

describe('drawing a diagram', () => {
  it('lays nodes out along their edges and reads back as the same graph', () => {
    const scene = new Scene();
    const d = scene.draw({
      nodes: [
        { key: 'a', text: 'Start', shape: 'ellipse', color: 'green' },
        { key: 'b', text: 'Valid?', shape: 'diamond' },
        { key: 'c', text: 'Save it' },
        { key: 'd', text: 'Reject' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', text: 'yes' },
        { from: 'b', to: 'd', text: 'no', style: 'dashed', arrow: 'both', color: 'blue' },
      ],
    });
    const { shapes, connectors, texts, otherElements } = scene.summary;
    assert.deepEqual(new Set(shapes.map((s) => `${s.type} ${s.text} ${s.color}`)), new Set(['ellipse Start green', 'diamond Valid? none', 'rectangle Save it none', 'rectangle Reject none']));
    assert.deepEqual(
      connectors.map(({ id: _, ...c }) => c),
      [
        { from: d.nodes.a, to: d.nodes.b, text: '', arrow: 'end', style: 'solid', color: 'black' },
        { from: d.nodes.b, to: d.nodes.c, text: 'yes', arrow: 'end', style: 'solid', color: 'black' },
        { from: d.nodes.b, to: d.nodes.d, text: 'no', arrow: 'both', style: 'dashed', color: 'blue' },
      ],
    );
    assert.deepEqual(texts, [], 'labels are not listed as loose text');
    assert.equal(otherElements, 0);

    const at = (key: string) => scene.elements.get(d.nodes[key])!;
    assert.ok(at('a').y + at('a').height < at('b').y && at('b').y + at('b').height < at('c').y);
    assert.equal(overlap(at('c'), at('d')), false);
    const { start, end } = scene.ends(d.connectors[1]);
    assert.ok(gap(at('b'), start) < 6 && gap(at('c'), end) < 6);
  });

  it('flows right when asked, and goes below what is on the board', () => {
    const scene = new Scene();
    scene.draw({ nodes: [{ key: 'old', text: 'Old' }], edges: [] });
    const old = scene.live[0];
    const { nodes } = scene.draw({ nodes: [{ key: 'a' }, { key: 'b' }], edges: [{ from: 'a', to: 'b' }], direction: 'right' });
    const [a, b] = [scene.elements.get(nodes.a)!, scene.elements.get(nodes.b)!];
    assert.ok(a.x + a.width < b.x && a.y === b.y);
    assert.ok(a.y > old.y + old.height);
  });

  it('draws groups as frames around their nodes, and only those', () => {
    const scene = new Scene();
    const { nodes, groups } = scene.draw({
      nodes: [{ key: 'u', text: 'User' }, { key: 'api', text: 'API', group: 'VPC' }, { key: 'db', text: 'DB', group: 'VPC' }, { key: 's3', text: 'S3' }],
      edges: [{ from: 'u', to: 'api' }, { from: 'api', to: 'db' }, { from: 'u', to: 's3' }],
    });
    const frame = scene.elements.get(groups.VPC)!;
    for (const [key, id] of Object.entries(nodes)) {
      const node = scene.elements.get(id)!;
      const member = key === 'api' || key === 'db';
      assert.equal(node.frameId, member ? frame.id : null);
      assert.equal(overlap(node, frame), member);
      assert.ok((frame.index as string) < (node.index as string), 'the frame is behind');
    }
    assert.equal(scene.summary.shapes.find((s) => s.id === nodes.db)!.group, 'VPC');
  });

  it('keeps given positions, and connects to shapes and notes already there', () => {
    const scene = new Scene();
    const note = Board.addNote(scene.list, { text: 'Idea' });
    scene.apply(note.changed);
    const { nodes, connectors } = scene.draw({ nodes: [{ key: 'a', text: 'A', x: 600, y: 40 }], edges: [{ from: note.created.id, to: 'a' }] });
    const a = scene.elements.get(nodes.a)!;
    assert.deepEqual([a.x, a.y], [600, 40]);
    assert.equal(scene.summary.connectors[0].from, note.created.id);

    // The connector follows the note when it is moved, and goes with it.
    const before = scene.ends(connectors[0]).start;
    scene.apply(Board.addColumns(scene.list, ['Done']));
    scene.apply(Board.moveNote(scene.list, note.created.id, 'Done'));
    const after = scene.ends(connectors[0]).start;
    assert.notDeepEqual(after, before);
    assert.ok(gap(scene.elements.get(note.created.id)!, after) < 6);
    scene.apply(Board.deleteNote(scene.list, note.created.id));
    assert.deepEqual(scene.summary.connectors, []);
  });

  it('keeps arrows between the same two shapes apart, and loops', () => {
    const scene = new Scene();
    const { connectors } = scene.draw({
      nodes: [{ key: 'a', x: 0, y: 0 }, { key: 'b', x: 400, y: 0 }],
      edges: [{ from: 'a', to: 'b', text: 'go' }, { from: 'b', to: 'a', text: 'back' }, { from: 'a', to: 'b', text: 'again' }, { from: 'a', to: 'a', text: 'loop' }],
    });
    const labels = connectors.map((id) => scene.label(id)!);
    for (const a of labels) for (const b of labels) if (a !== b) assert.equal(overlap(a, b), false, `${a.text} / ${b.text}`);
  });

  it('refuses what it cannot draw, and draws nothing then', () => {
    const scene = new Scene();
    assert.throws(() => scene.draw({ nodes: [{ key: 'a' }], edges: [{ from: 'a', to: 'b' }] }), /No node "b"/);
    assert.throws(() => scene.draw({ nodes: [{ key: 'a' }, { key: 'a' }], edges: [] }), /key "a"/);
    assert.throws(() => scene.draw({ nodes: [{ key: 'a', x: 1 }], edges: [] }), /both x and y/);
    assert.throws(() => scene.draw({ nodes: [], edges: [] }), /Nothing to draw/);
    assert.equal(scene.live.length, 0);
  });

  it('lays out a large graph with cycles, groups and labels', () => {
    const scene = new Scene();
    const nodes = Array.from({ length: 120 }, (_, i) => ({ key: `n${i}`, text: `Node ${i}`, group: i % 4 === 0 ? `g${i % 12}` : undefined }));
    const edges = Array.from({ length: 240 }, (_, i) => ({ from: `n${i % 120}`, to: `n${(i * 7 + 3) % 120}`, text: i % 5 === 0 ? 'x' : undefined }));
    const drawn = scene.draw({ nodes, edges });
    const placed = Object.values(drawn.nodes).map((id) => scene.elements.get(id)!);
    for (let i = 0; i < placed.length; i++) for (let j = 0; j < i; j++) assert.equal(overlap(placed[i], placed[j]), false);
    for (const e of scene.live) assert.ok([e.x, e.y, e.width, e.height, ...(e.points ?? []).flat()].every(Number.isFinite));
  });
});

describe('changing a diagram', () => {
  const pair = () => {
    const scene = new Scene();
    const d = scene.draw({ nodes: [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }], edges: [{ from: 'a', to: 'b', text: 'to' }] });
    return { scene, a: d.nodes.a, b: d.nodes.b, edge: d.connectors[0] };
  };

  it('moves a shape with its label and connectors', () => {
    const { scene, a, b, edge } = pair();
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: b, x: 700, y: -300 }]));
    const shape = scene.elements.get(b)!;
    const label = scene.label(b)!;
    assert.deepEqual([shape.x, shape.y], [700, -300]);
    assert.ok(Math.abs(label.x + label.width / 2 - (700 + shape.width / 2)) < 1);
    const { start, end } = scene.ends(edge);
    assert.ok(gap(scene.elements.get(a)!, start) < 6 && gap(shape, end) < 6);
    const text = scene.label(edge)!;
    assert.ok(Math.abs(text.x + text.width / 2 - (start[0] + end[0]) / 2) < 1, 'its label stays in the middle');
  });

  it('changes text, shape, color and connectors; shapes grow for their text', () => {
    const { scene, a, edge } = pair();
    const before = scene.elements.get(a)!;
    scene.apply(
      Diagram.updateDiagram(scene.list, [
        { id: a, text: 'A much longer description of what happens here', shape: 'diamond', color: 'pink', style: 'dotted' },
        { id: edge, text: '', style: 'dashed', arrow: 'none' },
      ]),
    );
    const shape = scene.elements.get(a)!;
    assert.ok(shape.width > before.width && shape.height > before.height);
    const label = scene.label(a)!;
    assert.ok(label.width <= maxTextWidth(shape, 20));
    const summary = scene.summary;
    assert.partialDeepStrictEqual(summary.shapes.find((s) => s.id === a), { type: 'diamond', color: 'pink' });
    assert.partialDeepStrictEqual(summary.connectors[0], { text: '', style: 'dashed', arrow: 'none' });
  });

  it('keeps the bends and angles of connectors the owner drew', () => {
    const { scene, a, b, edge } = pair();
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: a, x: 0, y: 0 }, { id: b, x: 400, y: 300 }]));
    const [from, to] = [scene.elements.get(a)!, scene.elements.get(b)!];
    const start = [from.x + from.width + 5, 30];
    const end = [to.x - 5, 330];
    const elbow = { ...scene.elements.get(edge)!, x: start[0], y: start[1], elbowed: true, customData: undefined, roundness: null, points: [[0, 0], [100, 0], [100, 300], [end[0] - start[0], 300]] };
    scene.elements.set(edge, elbow);
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: b, x: 500, y: 200 }]));
    const points = scene.elements.get(edge)!.points!;
    assert.deepEqual(points.at(-1), [end[0] + 100 - start[0], 200]);
    for (let i = 1; i < points.length; i++) assert.ok(points[i][0] === points[i - 1][0] || points[i][1] === points[i - 1][1]);
  });

  it('deletes shapes with their connectors, and groups without their contents', () => {
    const { scene, a, b } = pair();
    scene.apply(Diagram.deleteFromDiagram(scene.list, [a]));
    assert.deepEqual(scene.summary.shapes.map((s) => s.id), [b]);
    assert.deepEqual(scene.summary.connectors, []);
    assert.deepEqual(scene.elements.get(b)!.boundElements!.map((e) => e.type), ['text']);

    const { groups, nodes } = scene.draw({ nodes: [{ key: 'x', text: 'X', group: 'G' }], edges: [] });
    scene.apply(Diagram.deleteFromDiagram(scene.list, [groups.G]));
    assert.equal(scene.elements.get(nodes.x)!.frameId, null);
    assert.deepEqual(scene.summary.columns, []);
  });

  it('sends notes, labels and what an element lacks elsewhere', () => {
    const { scene, a, edge } = pair();
    const note = Board.addNote(scene.list, { text: 'n' });
    scene.apply(note.changed);
    const update = (change: Diagram.ChangeInput) => () => Diagram.updateDiagram(scene.list, [change]);
    assert.throws(update({ id: note.created.id, text: 'x' }), /update_note/);
    assert.throws(update({ id: scene.label(a)!.id, text: 'x' }), new RegExp(a));
    assert.throws(update({ id: edge, x: 5 }), /connector: it has no x/);
    assert.throws(update({ id: 'nope' }), /Nothing with id/);
  });
});

describe('waypoints and crossings', () => {
  // A ground wire from the left to a rail on the right, with a button between.
  const wiring = (via?: { x: number; y: number }[]) => {
    const scene = new Scene();
    const d = scene.draw({
      nodes: [
        { key: 'gnd', text: 'GND', x: 0, y: 0, width: 120, height: 60 },
        { key: 'button', text: 'Button 3', x: 300, y: 0, width: 120, height: 60 },
        { key: 'rail', text: 'Rail', x: 600, y: -200, width: 80, height: 460 },
        { key: 'board', x: -50, y: -250, width: 800, height: 600 },
      ],
      edges: [{ from: 'gnd', to: 'rail', color: 'green', text: 'ground', via }],
    });
    const wire = d.connectors[0];
    const points = () => {
      const e = scene.elements.get(wire)!;
      return e.points!.map(([x, y]) => [e.x + x, e.y + y]);
    };
    return { scene, d, wire, points, warnings: () => Diagram.crossings(scene.list, [...scene.live]) };
  };
  const via = [{ x: 60, y: 150 }, { x: 500, y: 150 }];

  it('warns of a connector that crosses a shape, and not of one led around it', () => {
    const straight = wiring();
    assert.equal(straight.warnings().length, 1, 'not of the board that both ends are on');
    assert.match(straight.warnings()[0], new RegExp(`${straight.wire}.*"GND" to "Rail".*"Button 3"`));
    assert.deepEqual(Diagram.crossings(straight.scene.list, []), [], 'only of what was changed');

    const around = wiring(via);
    assert.deepEqual(around.warnings(), []);
    assert.equal(around.scene.summary.connectors[0].color, 'green');
    // It leaves GND straight down and meets the rail straight on.
    assert.deepEqual(around.points(), [[60, 65], [60, 150], [500, 150], [595, 150]]);

    // Moving the button into its way is noticed too.
    const moved = Diagram.updateDiagram(around.scene.list, [{ id: around.d.nodes.button, x: 300, y: 120 }]);
    around.scene.apply(moved);
    assert.equal(Diagram.crossings(around.scene.list, moved).length, 1);
  });

  it('keeps waypoints when a shape moves, and moves them when both do', () => {
    const { scene, d, points } = wiring(via);
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: d.nodes.rail, x: 700, y: -200 }]));
    assert.deepEqual(points(), [[60, 65], [60, 150], [500, 150], [695, 150]]);
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: d.nodes.gnd, x: 10, y: 20 }, { id: d.nodes.rail, x: 710, y: -180 }]));
    assert.deepEqual(points(), [[70, 85], [70, 170], [510, 170], [705, 170]]);
  });

  it('changes and removes waypoints and color', () => {
    const { scene, wire, points } = wiring();
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: wire, via, color: '#123456' }]));
    assert.equal(points().length, 4);
    assert.equal(scene.summary.connectors[0].color, '#123456');
    scene.apply(Diagram.updateDiagram(scene.list, [{ id: wire, via: [] }]));
    assert.equal(points().length, 2);
    assert.throws(() => Diagram.updateDiagram(scene.list, [{ id: wire, color: 'none' }]), /not a line color/);
    assert.throws(() => scene.draw({ nodes: [{ key: 'a' }, { key: 'b' }], edges: [{ from: 'a', to: 'b', via }] }), /give node "a" its x and y/);
  });

  it('meets every kind of shape at its outline, and aims the editor there', () => {
    for (const type of ['rectangle', 'ellipse', 'diamond']) {
      const shape = { id: 's', type, x: 0, y: 0, width: 80, height: 400, version: 1, versionNonce: 1 };
      const waypoint = { x: -200, y: 60 };
      const tip = attachPoint(shape, waypoint);
      assert.equal(tip.y, 60);
      assert.equal(crosses(shape, [waypoint, tip]), false);
      assert.equal(crosses(shape, [waypoint, { x: tip.x + 8, y: 60 }]), true);
      // 140 of 200 above the middle, on the lines between opposite corners.
      assert.ok(Math.abs(Math.abs(focusOf(shape, waypoint, tip)) - 0.7) < 0.001, type);
      assert.equal(focusOf(shape, { x: -200, y: 200 }, { x: -5, y: 200 }), 0);
    }
  });
});

describe('text and pictures', () => {
  it('wraps at spaces, keeps line breaks, and splits long words', () => {
    assert.deepEqual(wrap('one two\nthree', 20, 1000), ['one two', 'three']);
    const lines = wrap('aaa bbb ccc dddddddddddddddddddd', 20, 80);
    assert.ok(lines.length > 3 && lines.every((l) => textWidth(l, 20) <= 80));
  });

  it('draws text, arrowheads, dashes and group names, whatever the text', async () => {
    const scene = new Scene();
    scene.draw({
      nodes: [{ key: 'a', text: 'R&D <b> "x" \u0000 \ud800', group: 'A & B' }, { key: 'b', text: 'Two\nlines' }],
      edges: [{ from: 'a', to: 'b', text: 'uses', style: 'dashed' }],
    });
    const { svg } = toSvg(scene.live)!;
    for (const part of ['R&amp;D &lt;b&gt;', '>Two</text>', '>uses</text>', 'A &amp; B', 'stroke-dasharray']) assert.ok(svg.includes(part), part);
    const png = await toPng(scene.live);
    assert.ok(png && png.subarray(1, 4).toString() === 'PNG');
    // Text shows: the same picture without it is different.
    const without = await toPng(scene.live.filter((e) => e.type !== 'text'));
    assert.notDeepEqual(png, without);
  });
});
