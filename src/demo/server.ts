import {
  wins,
  type ClientMessage,
  type Peer,
  type ServerMessage,
  type SyncedElement,
  type SyncedFile,
} from '../../shared/protocol.ts';

// A collab server simulated in the page, for the demo: no network, no sign-in,
// nothing stored. It merges like server/src/rooms.ts (an edit is kept only if
// it wins: the higher version, then the lower versionNonce) and relays what it
// keeps. Every message crosses a link with an adjustable delay, so peers edit
// without seeing each other's latest edits, as they would over a slow network.
//
// It also notices concurrent edits, which the real server has no need to: an
// edit to an element whose newest version, written by someone else, the
// sender had not yet received.

type Versioned = { version: number; versionNonce: number };

export type Conflict = {
  // One entry per element per burst of concurrent edits.
  key: number;
  elementId: string;
  // The peer whose edit the room kept, and the one whose edit lost.
  kept: string;
  lost: string;
  keptVersion: Versioned;
  lostVersion: Versioned;
  // Why the kept edit won: more edits (a higher version), or a tie broken by
  // the lower versionNonce.
  reason: 'version' | 'nonce';
  // Concurrent edits to this element in the burst.
  count: number;
  last: number;
};

// Concurrent edits to one element within this long of each other are one entry.
const BURST_MS = 2_500;
const CONFLICTS_KEPT = 30;

export type Link = {
  send(message: ClientMessage): void;
  // Offline, messages wait at both ends and arrive in order once back online,
  // as edits made during a dropped connection are sent on reconnecting.
  // Cursor movements are dropped instead: nobody replays an old cursor.
  setOnline(online: boolean): void;
  readonly online: boolean;
  close(): void;
};

// Delivers messages after a delay, in the order they were sent, like one
// direction of a WebSocket. Each message is copied, as if serialised.
class Pipe<T> {
  private queue: { at: number; message: T }[] = [];
  private held: T[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  online = true;
  private delayMs: () => number;
  private deliver: (message: T) => void;
  private droppedOffline: (message: T) => boolean;

  constructor(delayMs: () => number, deliver: (message: T) => void, droppedOffline: (message: T) => boolean) {
    this.delayMs = delayMs;
    this.deliver = deliver;
    this.droppedOffline = droppedOffline;
  }

  push(message: T): void {
    const copy = structuredClone(message);
    if (!this.online) {
      if (!this.droppedOffline(copy)) this.held.push(copy);
      return;
    }
    const tail = this.queue.at(-1)?.at ?? 0;
    this.queue.push({ at: Math.max(Date.now() + this.delayMs(), tail), message: copy });
    this.schedule();
  }

  setOnline(online: boolean): void {
    this.online = online;
    if (!online) return;
    const held = this.held;
    this.held = [];
    for (const message of held) this.push(message);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.queue = [];
    this.held = [];
  }

  private schedule(): void {
    if (this.timer !== undefined || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      while (this.queue.length > 0 && this.queue[0].at <= now) this.deliver(this.queue.shift()!.message);
      this.schedule();
    }, Math.max(0, this.queue[0].at - Date.now()));
  }
}

type Connection = {
  peer: Peer;
  toServer: Pipe<ClientMessage>;
  toPeer: Pipe<ServerMessage>;
  // The newest version of each element this peer has been sent. Not what it
  // sent: a peer's own version 7 says nothing about whether it has seen
  // someone else's version 7.
  seen: Map<string, number>;
};

export class DemoServer {
  readonly elements = new Map<string, SyncedElement>();
  // Who wrote the version of each element the room has.
  readonly writers = new Map<string, string>();
  private files = new Map<string, SyncedFile>();
  private connections = new Map<string, Connection>();
  private conflicts: Conflict[] = [];
  private nextKey = 1;
  private listeners = new Set<() => void>();
  // One way, so a round trip takes twice this.
  latencyMs: number;

  constructor({ latencyMs = 150 } = {}) {
    this.latencyMs = latencyMs;
  }

  connect(peer: Peer, deliver: (message: ServerMessage) => void): Link {
    const connection: Connection = {
      peer,
      seen: new Map(),
      toServer: new Pipe<ClientMessage>(
        () => this.latencyMs,
        (message) => this.connections.get(peer.id) === connection && this.receive(connection, message),
        (message) => message.type === 'pointer',
      ),
      toPeer: new Pipe<ServerMessage>(
        () => this.latencyMs,
        (message) => {
          if (this.connections.get(peer.id) !== connection) return;
          if (message.type === 'init' || message.type === 'update') {
            for (const element of message.elements) this.markSeen(connection, element);
          }
          deliver(message);
        },
        (message) => message.type === 'pointer',
      ),
    };
    for (const other of this.connections.values()) other.toPeer.push({ type: 'peer-joined', peer });
    connection.toPeer.push({
      type: 'init',
      you: peer,
      peers: [...this.connections.values()].map((other) => other.peer),
      elements: [...this.elements.values()],
      fileIds: [...this.files.keys()],
    });
    this.connections.set(peer.id, connection);

    return {
      send: (message) => connection.toServer.push(message),
      setOnline: (online) => {
        // Edits sent while offline reach the server before the edits it
        // relayed meanwhile reach the peer, as on reconnecting.
        connection.toServer.setOnline(online);
        connection.toPeer.setOnline(online);
        this.emit();
      },
      get online() {
        return connection.toServer.online;
      },
      close: () => {
        if (this.connections.get(peer.id) !== connection) return;
        connection.toServer.stop();
        connection.toPeer.stop();
        this.connections.delete(peer.id);
        for (const other of this.connections.values()) other.toPeer.push({ type: 'peer-left', id: peer.id });
      },
    };
  }

  stop(): void {
    for (const connection of this.connections.values()) {
      connection.toServer.stop();
      connection.toPeer.stop();
    }
    this.connections.clear();
    this.listeners.clear();
  }

  // Called after every change to the room's elements or conflicts.
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Newest first.
  recentConflicts(): readonly Conflict[] {
    return this.conflicts;
  }

  private receive(from: Connection, message: ClientMessage): void {
    switch (message.type) {
      case 'update':
        return this.update(from, message.elements);
      case 'pointer':
        return this.relay(from, {
          type: 'pointer',
          from: from.peer.id,
          pointer: message.pointer,
          button: message.button,
          selectedElementIds: message.selectedElementIds,
        });
      case 'files':
        for (const file of message.files) this.files.set(file.id, file);
        return this.relay(from, { type: 'files', files: message.files });
      case 'file-request':
        for (const id of message.ids) {
          const file = this.files.get(id);
          if (file) from.toPeer.push({ type: 'files', files: [file] });
        }
    }
  }

  private update(from: Connection, elements: SyncedElement[]): void {
    const accepted: SyncedElement[] = [];
    for (const element of elements) {
      const current = this.elements.get(element.id);
      const writer = this.writers.get(element.id);
      const concurrent =
        current !== undefined &&
        writer !== undefined &&
        writer !== from.peer.id &&
        (from.seen.get(element.id) ?? 0) < current.version;
      const won = wins(element, current);
      if (concurrent) this.recordConflict(element.id, from.peer.id, writer, won, element, current);
      if (!won) continue;
      this.elements.set(element.id, element);
      this.writers.set(element.id, from.peer.id);
      accepted.push(element);
    }
    if (accepted.length > 0) this.relay(from, { type: 'update', elements: accepted });
    this.emit();
  }

  private recordConflict(
    elementId: string,
    sender: string,
    writer: string,
    senderWon: boolean,
    sent: Versioned,
    current: Versioned,
  ): void {
    const now = Date.now();
    const kept = senderWon ? sender : writer;
    const lost = senderWon ? writer : sender;
    const keptVersion = senderWon ? sent : current;
    const lostVersion = senderWon ? current : sent;
    const entry: Omit<Conflict, 'key' | 'count'> = {
      elementId,
      kept,
      lost,
      keptVersion: { version: keptVersion.version, versionNonce: keptVersion.versionNonce },
      lostVersion: { version: lostVersion.version, versionNonce: lostVersion.versionNonce },
      reason: keptVersion.version !== lostVersion.version ? 'version' : 'nonce',
      last: now,
    };
    const open = this.conflicts.find((conflict) => conflict.elementId === elementId && now - conflict.last < BURST_MS);
    if (open) {
      Object.assign(open, entry, { count: open.count + 1 });
      // Most recently active first.
      this.conflicts = [open, ...this.conflicts.filter((conflict) => conflict !== open)];
    } else {
      this.conflicts = [{ ...entry, key: this.nextKey++, count: 1 }, ...this.conflicts].slice(0, CONFLICTS_KEPT);
    }
  }

  private markSeen(connection: Connection, element: Versioned & { id: string }): void {
    if ((connection.seen.get(element.id) ?? 0) < element.version) connection.seen.set(element.id, element.version);
  }

  private relay(from: Connection, message: ServerMessage): void {
    for (const connection of this.connections.values()) {
      if (connection !== from) connection.toPeer.push(message);
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

// What two copies of a scene must share to have converged: the same version of
// every element, deleted ones included.
export function fingerprint(elements: Iterable<Versioned & { id: string }>): string {
  return [...elements]
    .map((element) => `${element.id}:${element.version}:${element.versionNonce}`)
    .sort()
    .join(',');
}
