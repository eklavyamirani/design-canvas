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

// Where the room is kept between visits (src/demo/db.ts): the collab
// server's Store, for one room.
export interface RoomStore {
  loadElements(roomId: string): Promise<SyncedElement[]>;
  saveElements(roomId: string, elements: SyncedElement[]): Promise<void>;
  fileIds(roomId: string): Promise<string[]>;
  loadFiles(roomId: string, ids: string[]): Promise<SyncedFile[]>;
  saveFile(roomId: string, file: SyncedFile): Promise<void>;
}

// As server/src/rooms.ts: edits are written in batches, half a second after
// the first one, and a failed batch is tried again.
const FLUSH_DELAY_MS = 500;
const FLUSH_RETRY_MS = 5_000;

// Concurrent edits to one element within this long of each other are one entry.
const BURST_MS = 2_500;
const CONFLICTS_KEPT = 30;

// One message crossing one link, for the demo's "Behind the scenes" pane: the
// copy that was sent (as the far end receives it) and what became of it.
export type Wire = {
  seq: number;
  // up: from the peer to the server; down: from the server to the peer.
  dir: 'up' | 'down';
  // The peer at the other end of the link.
  peer: string;
  message: ClientMessage | ServerMessage;
  sentAt: number;
  // When it arrives (in flight) or arrived (delivered).
  arriveAt?: number;
  // held: the link is offline and it waits to be sent; dropped: cursor moves
  // made offline, and anything still queued when someone leaves.
  state: 'in-flight' | 'held' | 'delivered' | 'dropped';
  // A message the server relays: the one it received that caused it.
  cause?: number;
  // An update the server received: what it did with each element.
  verdicts?: Verdict[];
};

// The server's decision on one element of an update it received.
export type Verdict = {
  id: string;
  version: number;
  versionNonce: number;
  kept: boolean;
  reason: Reason;
  // The version the server had when it arrived, and who wrote it.
  had?: Versioned & { writer?: string };
  // Its writer is someone else and the sender had not received it.
  concurrent: boolean;
};

export type Reason =
  | 'new element'
  | 'higher version'
  | 'same version, lower versionNonce'
  | 'older version'
  | 'same version, higher versionNonce'
  | 'already has it';

// Every edit to one element that reached the server, kept or not.
export type Revision = Versioned & {
  seq: number;
  at: number;
  writer: string;
  kept: boolean;
  reason: Reason;
  concurrent: boolean;
};

const WIRES_KEPT = 400;
// Cursor moves are many times more frequent; kept apart so they don't push
// the edits out.
const POINTER_WIRES_KEPT = 150;
const REVISIONS_KEPT = 40;

export function judge(incoming: Versioned, current: Versioned | undefined): { kept: boolean; reason: Reason } {
  if (!current) return { kept: true, reason: 'new element' };
  if (incoming.version !== current.version) {
    return incoming.version > current.version
      ? { kept: true, reason: 'higher version' }
      : { kept: false, reason: 'older version' };
  }
  if (incoming.versionNonce < current.versionNonce) return { kept: true, reason: 'same version, lower versionNonce' };
  if (incoming.versionNonce > current.versionNonce) return { kept: false, reason: 'same version, higher versionNonce' };
  return { kept: false, reason: 'already has it' };
}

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
// direction of a WebSocket. Each message is copied, as if serialised, and
// recorded as a Wire.
type Queued<T> = { at: number; message: T; wire: Wire };

class Pipe<T extends ClientMessage | ServerMessage> {
  private queue: Queued<T>[] = [];
  private held: Queued<T>[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  online = true;
  private delayMs: () => number;
  private deliver: (message: T, wire: Wire) => void;
  private droppedOffline: (message: T) => boolean;
  private record: (message: T, cause: number | undefined) => Wire;

  constructor(
    delayMs: () => number,
    deliver: (message: T, wire: Wire) => void,
    droppedOffline: (message: T) => boolean,
    record: (message: T, cause: number | undefined) => Wire,
  ) {
    this.delayMs = delayMs;
    this.deliver = deliver;
    this.droppedOffline = droppedOffline;
    this.record = record;
  }

  push(message: T, cause?: number): void {
    const copy = structuredClone(message);
    this.enqueue({ at: 0, message: copy, wire: this.record(copy, cause) });
  }

  setOnline(online: boolean): void {
    this.online = online;
    if (!online) return;
    const held = this.held;
    this.held = [];
    for (const item of held) this.enqueue(item);
  }

  stop(): void {
    clearTimeout(this.timer);
    for (const item of [...this.queue, ...this.held]) item.wire.state = 'dropped';
    this.queue = [];
    this.held = [];
  }

  private enqueue(item: Queued<T>): void {
    if (!this.online) {
      if (this.droppedOffline(item.message)) {
        item.wire.state = 'dropped';
      } else {
        item.wire.state = 'held';
        this.held.push(item);
      }
      return;
    }
    const tail = this.queue.at(-1)?.at ?? 0;
    item.at = Math.max(Date.now() + this.delayMs(), tail);
    item.wire.state = 'in-flight';
    item.wire.arriveAt = item.at;
    this.queue.push(item);
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== undefined || this.queue.length === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = Date.now();
      while (this.queue.length > 0 && this.queue[0].at <= now) {
        const item = this.queue.shift()!;
        item.wire.state = 'delivered';
        item.wire.arriveAt = now;
        this.deliver(item.message, item.wire);
      }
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
  private wires: Wire[] = [];
  private pointerWires: Wire[] = [];
  private nextSeq = 1;
  private revisions = new Map<string, Revision[]>();
  readonly startedAt = Date.now();
  // One way, so a round trip takes twice this.
  latencyMs: number;
  private store: RoomStore | null = null;
  private roomId = '';
  // Accepted edits not yet written, by element.
  private dirty = new Map<string, SyncedElement>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private flushing: Promise<void> = Promise.resolve();
  // The last batch written, for "Behind the scenes".
  lastFlush: { at: number; count: number; error?: string } | null = null;

  constructor({ latencyMs = 150 } = {}) {
    this.latencyMs = latencyMs;
  }

  // Load the room from a store and keep writing to it, as the collab server
  // does. Before anyone connects.
  async open(store: RoomStore, roomId: string): Promise<void> {
    this.store = store;
    this.roomId = roomId;
    const [elements, fileIds] = await Promise.all([store.loadElements(roomId), store.fileIds(roomId)]);
    for (const element of elements) this.elements.set(element.id, element);
    for (const file of await store.loadFiles(roomId, fileIds)) this.files.set(file.id, file);
  }

  get pendingWrites(): number {
    return this.dirty.size;
  }

  // Serialised, so batches reach the store in order.
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      const store = this.store;
      if (!store || this.dirty.size === 0) return;
      const batch = this.dirty;
      this.dirty = new Map();
      try {
        await store.saveElements(this.roomId, [...batch.values()]);
        this.lastFlush = { at: Date.now(), count: batch.size };
      } catch (error) {
        this.lastFlush = { at: Date.now(), count: batch.size, error: String(error) };
        // Put them back unless a newer edit has replaced them meanwhile.
        for (const [id, element] of batch) if (!this.dirty.has(id)) this.dirty.set(id, element);
        this.scheduleFlush(FLUSH_RETRY_MS);
      }
      this.emit();
    });
    return this.flushing;
  }

  private scheduleFlush(delay: number): void {
    if (!this.store || this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, delay);
  }

  // The sequence number of the last message sent.
  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  // Messages on every link, newest last; cursor moves only if asked for.
  wireLog(withPointers = false): Wire[] {
    if (!withPointers) return this.wires;
    return [...this.wires, ...this.pointerWires].sort((a, b) => a.seq - b.seq);
  }

  // Every edit to an element that reached the server, oldest first.
  history(id: string): readonly Revision[] {
    return this.revisions.get(id) ?? [];
  }

  isOnline(peer: string): boolean {
    return this.connections.get(peer)?.toServer.online ?? false;
  }

  peers(): Peer[] {
    return [...this.connections.values()].map((connection) => connection.peer);
  }

  private wire(dir: Wire['dir'], peer: string, message: ClientMessage | ServerMessage, cause?: number): Wire {
    const wire: Wire = { seq: this.nextSeq++, dir, peer, message, sentAt: Date.now(), state: 'in-flight', cause };
    if (message.type === 'pointer') {
      this.pointerWires.push(wire);
      if (this.pointerWires.length > POINTER_WIRES_KEPT) this.pointerWires.shift();
    } else {
      this.wires.push(wire);
      if (this.wires.length > WIRES_KEPT) this.wires.shift();
    }
    return wire;
  }

  connect(peer: Peer, deliver: (message: ServerMessage) => void): Link {
    const connection: Connection = {
      peer,
      seen: new Map(),
      toServer: new Pipe<ClientMessage>(
        () => this.latencyMs,
        (message, wire) => this.connections.get(peer.id) === connection && this.receive(connection, message, wire),
        (message) => message.type === 'pointer',
        (message, cause) => this.wire('up', peer.id, message, cause),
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
        (message, cause) => this.wire('down', peer.id, message, cause),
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

  // save: write what is not written yet (leaving the demo); not when the
  // room is about to be started over.
  stop({ save = true } = {}): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (save) void this.flush();
    else this.dirty.clear();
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

  private receive(from: Connection, message: ClientMessage, wire: Wire): void {
    switch (message.type) {
      case 'update':
        return this.update(from, message.elements, wire);
      case 'pointer':
        return this.relay(from, wire.seq, {
          type: 'pointer',
          from: from.peer.id,
          pointer: message.pointer,
          button: message.button,
          selectedElementIds: message.selectedElementIds,
        });
      case 'files':
        for (const file of message.files) {
          if (!this.files.has(file.id)) void this.store?.saveFile(this.roomId, file).catch(() => {});
          this.files.set(file.id, file);
        }
        return this.relay(from, wire.seq, { type: 'files', files: message.files });
      case 'file-request':
        for (const id of message.ids) {
          const file = this.files.get(id);
          if (file) from.toPeer.push({ type: 'files', files: [file] }, wire.seq);
        }
    }
  }

  private update(from: Connection, elements: SyncedElement[], wire: Wire): void {
    const accepted: SyncedElement[] = [];
    const verdicts: Verdict[] = [];
    for (const element of elements) {
      const current = this.elements.get(element.id);
      const writer = this.writers.get(element.id);
      const concurrent =
        current !== undefined &&
        writer !== undefined &&
        writer !== from.peer.id &&
        (from.seen.get(element.id) ?? 0) < current.version;
      const won = wins(element, current);
      const { reason } = judge(element, current);
      verdicts.push({
        id: element.id,
        version: element.version,
        versionNonce: element.versionNonce,
        kept: won,
        reason,
        had: current && { version: current.version, versionNonce: current.versionNonce, writer },
        concurrent,
      });
      this.revise(element.id, {
        seq: wire.seq,
        at: Date.now(),
        writer: from.peer.id,
        version: element.version,
        versionNonce: element.versionNonce,
        kept: won,
        reason,
        concurrent,
      });
      if (concurrent) this.recordConflict(element.id, from.peer.id, writer, won, element, current);
      if (!won) continue;
      this.elements.set(element.id, element);
      this.writers.set(element.id, from.peer.id);
      this.dirty.set(element.id, element);
      accepted.push(element);
    }
    wire.verdicts = verdicts;
    if (accepted.length > 0) {
      this.relay(from, wire.seq, { type: 'update', elements: accepted });
      this.scheduleFlush(FLUSH_DELAY_MS);
    }
    this.emit();
  }

  private revise(id: string, revision: Revision): void {
    const list = this.revisions.get(id) ?? [];
    list.push(revision);
    if (list.length > REVISIONS_KEPT) list.shift();
    this.revisions.set(id, list);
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

  private relay(from: Connection, cause: number, message: ServerMessage): void {
    for (const connection of this.connections.values()) {
      if (connection !== from) connection.toPeer.push(message, cause);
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
