import assert from 'node:assert/strict';
import { boundTo, summarize, type BoardElement } from '../../shared/board.ts';
import { wins, type SyncedElement } from '../../shared/protocol.ts';
import * as Diagram from '../src/diagram.ts';

// A scene as Room keeps it, edited the way the MCP tools do (mcp.ts edit()).
export class Scene {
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
