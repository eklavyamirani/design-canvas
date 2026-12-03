import {
  wins,
  type Peer,
  type Pointer,
  type ServerMessage,
  type SyncedElement,
} from '../../shared/protocol.ts';
import type { DemoServer, Link } from './server.ts';

// Someone else in the room, as a simulated peer sees them.
export type Presence = { name: string; pointer?: Pointer; selected: string[] };

// A simulated collaborator: its own copy of the scene, kept the way an editor
// keeps one (remote elements merged with the same rule as the server), and
// edits made to that copy and sent on, as Excalidraw makes them (a new
// version, a new random versionNonce).
export class SimPeer {
  readonly replica = new Map<string, SyncedElement>();
  readonly others = new Map<string, Presence>();
  readonly link: Link;
  pointer = { x: 0, y: 0 };
  private button: 'up' | 'down' = 'up';
  private tool: Pointer['tool'] = 'pointer';
  private selected: Record<string, true> = {};
  readonly peer: Peer;

  constructor(peer: Peer, server: DemoServer) {
    this.peer = peer;
    this.link = server.connect(peer, (message) => this.receive(message));
  }

  live(): SyncedElement[] {
    return [...this.replica.values()].filter((element) => !element.isDeleted);
  }

  // New elements, made elsewhere with every field Excalidraw needs.
  add(elements: SyncedElement[]): void {
    for (const element of elements) this.replica.set(element.id, element);
    this.link.send({ type: 'update', elements });
  }

  // One edit to several elements, sent together, as a drag of a group is.
  edit(changes: Map<string, Partial<SyncedElement>>): void {
    const edited: SyncedElement[] = [];
    for (const [id, change] of changes) {
      const current = this.replica.get(id);
      if (!current) continue;
      const next: SyncedElement = {
        ...current,
        ...change,
        id,
        version: current.version + 1,
        versionNonce: randomNonce(),
        updated: Date.now(),
      };
      this.replica.set(id, next);
      edited.push(next);
    }
    if (edited.length > 0) this.link.send({ type: 'update', elements: edited });
  }

  movePointer(x: number, y: number): void {
    this.pointer = { x, y };
    this.sendPointer();
  }

  press(button: 'up' | 'down', tool: Pointer['tool'] = 'pointer'): void {
    this.button = button;
    this.tool = tool;
    this.sendPointer();
  }

  select(ids: string[]): void {
    this.selected = Object.fromEntries(ids.map((id) => [id, true as const]));
    this.sendPointer();
  }

  private sendPointer(): void {
    this.link.send({
      type: 'pointer',
      pointer: { ...this.pointer, tool: this.tool },
      button: this.button,
      selectedElementIds: this.selected,
    });
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case 'init':
        for (const peer of message.peers) this.others.set(peer.id, { name: peer.name, selected: [] });
        return this.merge(message.elements);
      case 'update':
        return this.merge(message.elements);
      case 'pointer': {
        const other = this.others.get(message.from);
        if (other) {
          other.pointer = message.pointer;
          other.selected = Object.keys(message.selectedElementIds);
        }
        return;
      }
      case 'peer-joined':
        this.others.set(message.peer.id, { name: message.peer.name, selected: [] });
        return;
      case 'peer-left':
        this.others.delete(message.id);
    }
  }

  private merge(elements: SyncedElement[]): void {
    for (const element of elements) {
      if (wins(element, this.replica.get(element.id))) this.replica.set(element.id, element);
    }
  }
}

export function randomNonce(): number {
  return Math.floor(Math.random() * 2 ** 31);
}

// What src/collab/Collab.ts needs of a WebSocket, connected to the simulated
// server instead: the editor syncs with the demo room through exactly the code
// it uses for a real one.
export class DemoSocket {
  readyState: number = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  private link: Link | null = null;

  constructor(server: DemoServer, peer: Peer, onLink?: (link: Link) => void) {
    // Opens after the caller has set its handlers, as a WebSocket does.
    setTimeout(() => {
      if (this.readyState !== 0) return;
      this.readyState = 1; // OPEN
      this.onopen?.();
      this.link = server.connect(peer, (message) => this.onmessage?.({ data: JSON.stringify(message) }));
      onLink?.(this.link);
    }, 0);
  }

  send(data: string): void {
    this.link?.send(JSON.parse(data));
  }

  close(): void {
    this.readyState = 3; // CLOSED
    this.link?.close();
    this.link = null;
    this.onclose?.();
  }
}
