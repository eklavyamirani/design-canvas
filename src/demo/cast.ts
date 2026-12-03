import { convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { Peer, SyncedElement } from '../../shared/protocol';
import { SimPeer } from './peer';
import type { DemoServer } from './server';

// The simulated people in the demo room. Their ids are chosen so that
// Excalidraw, which colours a collaborator by a hash of its id, gives each a
// different colour (see peerColor).
export const YOU: Peer = { id: 'you', name: 'You' };
export const MAYA: Peer = { id: 'maya', name: 'Maya' };
export const PRIYA: Peer = { id: 'priya', name: 'Priya' };
export const SAM: Peer = { id: 'sam-13', name: 'Sam' };

// Excalidraw's getClientColor, so the demo panel matches the cursors.
export function peerColor(id: string): string {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash << 5) - hash + id.charCodeAt(i);
  return `hsl(${(Math.abs(hash) % 37) * 10}, 100%, 83%)`;
}

export type CastOptions = {
  // Maya edits at all.
  mayaEdits: boolean;
  // Maya goes for whatever you have selected, quickly, so her edits and
  // yours land at the same time.
  mayaContests: boolean;
};

const STEP_MS = 50;
const NOTES = ['Edge case?', 'Cache here', 'Retry on 5xx', 'Ship it 👍', 'Needs a test', 'Rename?', 'Async?'];
// Excalidraw's light background shades, and its stroke colours.
const BACKGROUNDS = ['#ffc9c9', '#b2f2bb', '#a5d8ff', '#ffec99', '#eebefa'];
const STROKES = ['#e03131', '#2f9e44', '#1971c2', '#f08c00', '#9c36b5'];
const FILLABLE = new Set(['rectangle', 'ellipse', 'diamond']);
const UNEDITABLE = new Set(['frame', 'magicframe', 'embeddable', 'iframe', 'selection']);

class Stopped extends Error {}

export class Cast {
  readonly maya: SimPeer;
  readonly priya: SimPeer;
  readonly sam: SimPeer;
  private abort = new AbortController();
  // Elements Maya drew, as opposed to yours.
  private mine = new Set<string>();
  options: CastOptions;

  constructor(server: DemoServer, options: CastOptions) {
    this.options = options;
    this.maya = new SimPeer(MAYA, server);
    this.priya = new SimPeer(PRIYA, server);
    this.sam = new SimPeer(SAM, server);
  }

  get peers(): SimPeer[] {
    return [this.maya, this.priya, this.sam];
  }

  start(): void {
    for (const loop of [this.mayaLoop, this.priyaLoop, this.samLoop]) {
      loop.call(this).catch((error) => {
        if (!(error instanceof Stopped)) console.error('demo', error);
      });
    }
  }

  stop(): void {
    this.abort.abort();
    for (const peer of this.peers) peer.link.close();
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.abort.signal;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Stopped());
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => (clearTimeout(timer), reject(new Stopped())), { once: true });
    });
  }

  private async glide(peer: SimPeer, to: Point, ms: number): Promise<void> {
    const from = { ...peer.pointer };
    const steps = Math.max(1, Math.round(ms / STEP_MS));
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      peer.movePointer(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
      await this.sleep(STEP_MS);
    }
  }

  // Maya edits: mostly your shapes (moving or recolouring them), sometimes
  // adding a note of her own.
  private async mayaLoop(): Promise<void> {
    const maya = this.maya;
    await this.sleep(1_500);
    for (;;) {
      if (!this.options.mayaEdits) {
        await this.sleep(400);
        continue;
      }
      const selected = this.yourSelection();
      const yours = this.editable().filter((element) => !this.mine.has(element.id));
      if (this.options.mayaContests && selected) {
        await (Math.random() < 0.75 ? this.move(selected) : this.recolor(selected));
        await this.sleep(rand(300, 700));
        continue;
      }
      const notes = [...this.mine].filter((id) => maya.replica.get(id)?.isDeleted === false).length / 2;
      if (yours.length === 0) {
        // Something to look at on an empty canvas, until you start drawing.
        if (notes < 3) await this.addNote();
      } else if (notes < 5 && Math.random() < 0.2) {
        await this.addNote();
      } else {
        const target = selected && Math.random() < 0.5 ? selected : pick(yours);
        await (Math.random() < 0.65 ? this.move(target) : this.recolor(target));
      }
      await this.sleep(rand(1_800, 3_500));
    }
  }

  // Priya watches: her cursor trails yours.
  private async priyaLoop(): Promise<void> {
    const priya = this.priya;
    priya.movePointer(200, 200);
    for (let tick = 0; ; tick++) {
      await this.sleep(60);
      const target = this.priya.others.get(YOU.id)?.pointer;
      if (!target) continue;
      const goal = { x: target.x - 70 + Math.sin(tick / 25) * 30, y: target.y + 60 + Math.cos(tick / 31) * 20 };
      const dx = goal.x - priya.pointer.x;
      const dy = goal.y - priya.pointer.y;
      if (Math.hypot(dx, dy) < 1) continue;
      priya.movePointer(priya.pointer.x + dx * 0.12, priya.pointer.y + dy * 0.12);
    }
  }

  // Sam watches: he looks around the drawing and now and then circles
  // something with the laser pointer.
  private async samLoop(): Promise<void> {
    const sam = this.sam;
    sam.movePointer(400, 120);
    await this.sleep(800);
    for (;;) {
      const elements = sam.live();
      const target = elements.length > 0 ? center(bounds(pick(elements))) : { x: rand(100, 600), y: rand(100, 400) };
      await this.glide(sam, { x: target.x + rand(-40, 40), y: target.y + rand(-40, 40) }, rand(900, 1_600));
      if (elements.length > 0 && Math.random() < 0.3) {
        sam.press('down', 'laser');
        const radius = rand(50, 80);
        for (let i = 0; i <= 32; i++) {
          const angle = (i / 32) * Math.PI * 2;
          sam.movePointer(target.x + Math.cos(angle) * radius, target.y + Math.sin(angle) * radius);
          await this.sleep(STEP_MS);
        }
        sam.press('up', 'pointer');
      }
      await this.sleep(rand(1_500, 3_500));
    }
  }

  // The element you have selected, as Maya last heard from your cursor.
  private yourSelection(): SyncedElement | null {
    const ids = this.maya.others.get(YOU.id)?.selected ?? [];
    for (const id of ids) {
      const element = this.editableElement(id);
      if (element) return element;
    }
    return null;
  }

  private editable(): SyncedElement[] {
    return this.maya
      .live()
      .map((element) => this.editableElement(element.id))
      .filter((element): element is SyncedElement => element !== null);
  }

  // The element itself, or the shape a label belongs to; null if Maya leaves
  // it alone (locked, deleted, a frame or embed).
  private editableElement(id: string): SyncedElement | null {
    let element = this.maya.replica.get(id);
    if (element && typeof element.containerId === 'string') element = this.maya.replica.get(element.containerId);
    if (!element || element.isDeleted || element.locked || UNEDITABLE.has(element.type as string)) return null;
    return element;
  }

  // What moves with an element: its outermost group, and the labels of all of it.
  private moveSet(target: SyncedElement): SyncedElement[] {
    const live = this.maya.live();
    const groups = target.groupIds as string[] | undefined;
    const group = groups?.at(-1);
    const shapes = group ? live.filter((element) => (element.groupIds as string[]).includes(group)) : [target];
    const ids = new Set(shapes.map((shape) => shape.id));
    const labels = live.filter((element) => typeof element.containerId === 'string' && ids.has(element.containerId));
    return [...shapes, ...labels.filter((label) => !ids.has(label.id))];
  }

  private async move(target: SyncedElement): Promise<void> {
    const maya = this.maya;
    const set = this.moveSet(target);
    // An arrow bound to a shape would be left behind: recolour instead.
    if (set.some(hasArrowBinding)) return this.recolor(target);
    const start = center(unionBounds(set));
    await this.glide(maya, start, rand(500, 800));
    maya.select(set.filter((element) => typeof element.containerId !== 'string').map((element) => element.id));
    maya.press('down');
    const origins = new Map(set.map((element) => [element.id, { x: element.x as number, y: element.y as number }]));
    const angle = Math.random() * Math.PI * 2;
    const distance = rand(90, 170);
    const dx = Math.cos(angle) * distance;
    const dy = Math.sin(angle) * distance;
    const steps = 16;
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      const changes = new Map<string, Partial<SyncedElement>>();
      for (const [id, origin] of origins) changes.set(id, { x: origin.x + dx * t, y: origin.y + dy * t });
      maya.edit(changes);
      maya.movePointer(start.x + dx * t, start.y + dy * t);
      await this.sleep(STEP_MS);
    }
    maya.press('up');
    await this.sleep(500);
    maya.select([]);
  }

  private async recolor(target: SyncedElement): Promise<void> {
    const maya = this.maya;
    const set = this.moveSet(target).filter((element) => typeof element.containerId !== 'string');
    await this.glide(maya, center(unionBounds(set)), rand(500, 800));
    maya.select(set.map((element) => element.id));
    await this.sleep(350);
    const changes = new Map<string, Partial<SyncedElement>>();
    for (const element of set) {
      // Read again: it may have changed while Maya's cursor travelled.
      const current = maya.replica.get(element.id) ?? element;
      changes.set(
        element.id,
        FILLABLE.has(current.type as string)
          ? { backgroundColor: pickOther(BACKGROUNDS, current.backgroundColor) }
          : { strokeColor: pickOther(STROKES, current.strokeColor) },
      );
    }
    maya.edit(changes);
    await this.sleep(700);
    maya.select([]);
  }

  // A sticky note, drawn out as you would draw it, near where you are working.
  private async addNote(): Promise<void> {
    const maya = this.maya;
    const width = 170;
    const height = 90;
    const you = maya.others.get(YOU.id)?.pointer;
    const origin = freeSpot(
      you ? { x: you.x + 160, y: you.y - 60 } : { x: rand(120, 360), y: rand(120, 260) },
      width,
      height,
      maya.live().map(bounds),
    );
    // The label is measured as it is made; with Excalidraw's hand-drawn font
    // not yet loaded it would be measured in a fallback font and overflow.
    await document.fonts.load('20px Excalifont').catch(() => undefined);
    const [shape, label] = convertToExcalidrawElements([
      {
        type: 'rectangle',
        x: origin.x,
        y: origin.y,
        width,
        height,
        backgroundColor: '#ffec99',
        fillStyle: 'solid',
        roundness: { type: 3 },
        label: { text: pick(NOTES) },
      },
    ]) as unknown as SyncedElement[];
    // After everything in the scene, as a newly drawn element is.
    shape.index = indexAfter(lastIndex(maya.replica.values()));
    label.index = indexAfter(shape.index as string);

    await this.glide(maya, origin, rand(500, 800));
    maya.press('down');
    maya.add([{ ...shape, width: 4, height: 4, boundElements: [] }]);
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      const t = ease(i / steps);
      const size = { width: 4 + (width - 4) * t, height: 4 + (height - 4) * t };
      maya.edit(new Map([[shape.id, size]]));
      maya.movePointer(origin.x + size.width, origin.y + size.height);
      await this.sleep(STEP_MS);
    }
    maya.press('up');
    maya.edit(new Map([[shape.id, { boundElements: shape.boundElements }]]));
    maya.add([label]);
    this.mine.add(shape.id);
    this.mine.add(label.id);
  }
}

type Point = { x: number; y: number };
type Box = { minX: number; minY: number; maxX: number; maxY: number };

function bounds(element: SyncedElement): Box {
  const x = element.x as number;
  const y = element.y as number;
  const points = element.points as [number, number][] | undefined;
  if (Array.isArray(points) && points.length > 0) {
    const xs = points.map((point) => point[0]);
    const ys = points.map((point) => point[1]);
    return { minX: x + Math.min(...xs), minY: y + Math.min(...ys), maxX: x + Math.max(...xs), maxY: y + Math.max(...ys) };
  }
  return { minX: x, minY: y, maxX: x + (element.width as number), maxY: y + (element.height as number) };
}

function unionBounds(elements: SyncedElement[]): Box {
  return elements.map(bounds).reduce((a, b) => ({
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  }));
}

// The first place near `near`, on a widening spiral, where a box of this size
// overlaps nothing (with some room around it).
function freeSpot(near: Point, width: number, height: number, taken: Box[]): Point {
  const gap = 24;
  for (let step = 0; step < 48; step++) {
    const angle = step * 2.4;
    const distance = step * 40;
    const x = near.x + Math.cos(angle) * distance;
    const y = near.y + Math.sin(angle) * distance;
    const clear = taken.every(
      (box) => x + width + gap < box.minX || x - gap > box.maxX || y + height + gap < box.minY || y - gap > box.maxY,
    );
    if (clear) return { x, y };
  }
  return near;
}

function center(box: Box): Point {
  return { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 };
}

function hasArrowBinding(element: SyncedElement): boolean {
  const bound = element.boundElements as { type: string }[] | null | undefined;
  return Boolean(bound?.some((other) => other.type === 'arrow') || element.startBinding || element.endBinding);
}

// Fractional indices sort as strings. A key with a character appended sorts
// right after it, and before any key that came after it; after the last key
// in the scene, that puts the new element on top.
function lastIndex(elements: Iterable<SyncedElement>): string | null {
  let last: string | null = null;
  for (const element of elements) {
    if (typeof element.index === 'string' && (last === null || element.index > last)) last = element.index;
  }
  return last;
}

function indexAfter(index: string | null): string {
  return index ? `${index}V` : 'a0';
}

function ease(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

function pickOther<T>(items: readonly T[], current: unknown): T {
  const others = items.filter((item) => item !== current);
  return pick(others.length > 0 ? others : items);
}
