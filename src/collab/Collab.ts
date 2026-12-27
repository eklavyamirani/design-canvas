import { CaptureUpdateAction, reconcileElements, restoreElements } from '@excalidraw/excalidraw';
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { RemoteExcalidrawElement } from '@excalidraw/excalidraw/data/reconcile';
import type {
  BinaryFileData,
  BinaryFiles,
  Collaborator,
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
  SocketId,
} from '@excalidraw/excalidraw/types';
import {
  LIMITS,
  type ClientMessage,
  type Peer,
  type ServerMessage,
  type SyncedElement,
  type SyncedFile,
} from '../../shared/protocol';
import { SyncedRecord } from './synced';

export type Status = 'connecting' | 'online' | 'offline' | 'signed-out' | 'not-found';

type PointerPayload = Parameters<NonNullable<ExcalidrawProps['onPointerUpdate']>>[0];

// CSS names of Excalidraw's fonts by fontFamily, for the ones notes use.
const FONT_NAMES: Record<number, string> = { 1: 'Virgil', 2: 'Helvetica', 3: 'Cascadia', 5: 'Excalifont', 6: 'Nunito', 7: 'Lilita One', 8: 'Comic Shanns' };

const SEND_INTERVAL_MS = 50;
const POINTER_INTERVAL_MS = 40;
const RETRY_MAX_MS = 15_000;

// Opens the connection to the collab server. The demo (src/demo/) passes one
// that connects to a server simulated in the page instead.
export type OpenSocket = (url: URL) => WebSocket;

export function roomUrl(roomId: string): string {
  return new URL(`r/${roomId}`, new URL(import.meta.env.BASE_URL, location.origin)).href;
}

function apiUrl(path: string): string {
  return new URL(`collab/${path}`, new URL(import.meta.env.BASE_URL, location.origin)).href;
}

// Fractional indices sort as plain strings; elements without one go last.
function indexOrder(a: unknown, b: unknown): number {
  if (typeof a !== 'string') return typeof b === 'string' ? 1 : 0;
  if (typeof b !== 'string') return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function createRoom(): Promise<string> {
  const response = await fetch(apiUrl('rooms'), { method: 'POST', redirect: 'manual' });
  if (!response.ok) throw new Error(`could not create a room (${response.status || 'signed out'})`);
  const { id } = (await response.json()) as { id: string };
  return id;
}

// Keeps one Excalidraw scene in sync with a room on the collab server
// (server/src/rooms.ts). Both ends merge with the same rule (the higher
// version wins, then the lower versionNonce), so every peer converges.
export class Collab {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retryMs = 1_000;
  private retryTimer: number | undefined;
  // What the server is known to have; only local edits that win against it
  // are sent.
  private synced = new SyncedRecord<OrderedExcalidrawElement>();
  private sendTimer: number | undefined;
  private knownFiles = new Set<string>();
  private requestedFiles = new Set<string>();
  private collaborators = new Map<SocketId, Collaborator>();
  private lastPointerSent = 0;

  constructor(
    readonly roomId: string,
    private api: ExcalidrawImperativeAPI,
    private onStatus: (status: Status) => void,
    private openSocket: OpenSocket = (url) => new WebSocket(url),
  ) {}

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.sendTimer);
    this.ws?.close(1000);
    this.ws = null;
  }

  // Excalidraw's onChange: local edits, and also our own updateScene calls.
  onChange(files: BinaryFiles): void {
    if (this.sendTimer === undefined) {
      this.sendTimer = window.setTimeout(() => {
        this.sendTimer = undefined;
        this.sendElements();
      }, SEND_INTERVAL_MS);
    }
    this.sendNewFiles(files);
  }

  onPointerUpdate(payload: PointerPayload): void {
    const now = Date.now();
    if (now - this.lastPointerSent < POINTER_INTERVAL_MS) return;
    this.lastPointerSent = now;
    this.send({
      type: 'pointer',
      pointer: { x: payload.pointer.x, y: payload.pointer.y, tool: payload.pointer.tool },
      button: payload.button,
      selectedElementIds: this.api.getAppState().selectedElementIds,
    });
  }

  private connect(): void {
    if (this.stopped) return;
    this.onStatus('connecting');
    const url = new URL(apiUrl(`rooms/${this.roomId}/ws`));
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = this.openSocket(url);
    this.ws = ws;
    ws.onmessage = (event) => this.receive(JSON.parse(event.data as string) as ServerMessage);
    ws.onopen = () => {
      this.retryMs = 1_000;
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearCollaborators();
      if (!this.stopped) void this.retry();
    };
  }

  // A refused WebSocket says nothing about why, so ask over HTTP.
  private async retry(): Promise<void> {
    const response = await fetch(apiUrl(`rooms/${this.roomId}`), { redirect: 'manual' }).catch(() => null);
    if (this.stopped) return;
    if (response && (response.type === 'opaqueredirect' || response.status === 401)) {
      // The platform sign-in expired; reconnecting can't work until a reload.
      return this.onStatus('signed-out');
    }
    if (response?.status === 404) return this.onStatus('not-found');
    this.onStatus('offline');
    this.retryTimer = window.setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(RETRY_MAX_MS, this.retryMs * 2);
  }

  private send(message: ClientMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case 'init':
        // A fresh connection: the server's scene is the new baseline, and any
        // local edits it lacks (made offline, or the drawing that started the
        // room) are sent right after.
        this.synced.clear();
        this.requestedFiles.clear();
        this.knownFiles = new Set(message.fileIds);
        this.applyRemote(message.elements);
        for (const peer of message.peers) this.setCollaborator(peer.id, { username: peer.name });
        this.updateCollaborators();
        this.onStatus('online');
        this.sendElements();
        this.sendNewFiles(this.api.getFiles());
        return;
      case 'update':
        return this.applyRemote(message.elements);
      case 'pointer':
        this.setCollaborator(message.from, {
          pointer: message.pointer,
          button: message.button,
          selectedElementIds: message.selectedElementIds,
        });
        return this.updateCollaborators();
      case 'peer-joined':
        this.setCollaborator(message.peer.id, { username: message.peer.name });
        return this.updateCollaborators();
      case 'peer-left':
        this.collaborators.delete(message.id as SocketId);
        return this.updateCollaborators();
      case 'files':
        for (const file of message.files) this.knownFiles.add(file.id);
        this.api.addFiles(message.files as BinaryFileData[]);
        return;
      case 'error':
        this.api.setToast({ message: message.message, closable: true });
    }
  }

  private applyRemote(remote: SyncedElement[]): void {
    const local = this.api.getSceneElementsIncludingDeleted();
    // restoreElements repairs what another editor version might send. Not
    // given the local scene: it would bump a stale remote element above the
    // local version and let it win. Sorted by fractional index, as it
    // re-indexes (and so re-versions) elements it finds out of order.
    const sorted = [...remote].sort((a, b) => indexOrder(a.index, b.index));
    const restored = this.layOut(restoreElements(sorted as never, null) as unknown as RemoteExcalidrawElement[]);
    // Only elements that survived restore count: one this editor can't load
    // must not later look deleted to it.
    this.synced.received(restored);
    const elements = reconcileElements(local, restored, this.api.getAppState());
    this.api.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER });
    this.requestMissingFiles();
  }

  // Text Claude writes (server/src/board.ts, diagram.ts) comes unwrapped, or
  // wrapped by estimate, with customData.layout set: wrapping needs the font's
  // real metrics, which only the editor has. Laid out here, as each editor
  // receives it; the version stays, so nothing is sent back.
  private layOut(restored: RemoteExcalidrawElement[]): RemoteExcalidrawElement[] {
    const pending = restored.filter(
      (e) => e.type === 'text' && e.customData?.layout === true && !e.isDeleted,
    );
    if (pending.length === 0) return restored;
    // Measured with a fallback font, the text would be clipped once the real
    // one arrives: lay it out again then.
    const fonts = new Set(pending.map((e) => (e.type === 'text' ? `${e.fontSize}px ${FONT_NAMES[e.fontFamily] ?? 'Excalifont'}` : '')));
    const missing = [...fonts].filter((font) => font && !document.fonts.check(font));
    if (missing.length > 0) {
      void Promise.all(missing.map((font) => document.fonts.load(font))).then(() => this.layOutAgain(pending.map((e) => e.id)));
    }
    const byId = new Map<string, RemoteExcalidrawElement>(restored.map((e) => [e.id, e]));
    const local = new Map(this.api.getSceneElementsIncludingDeleted().map((e) => [e.id, e]));
    for (const text of pending) {
      if (text.type !== 'text') continue;
      const container = text.containerId ? (byId.get(text.containerId) ?? local.get(text.containerId)) : null;
      if (container === undefined) continue;
      // From the unwrapped text, not lines wrapped with other metrics.
      const unwrapped = { ...text, text: text.originalText };
      const fixed = restoreElements(container ? [container, unwrapped] : [unwrapped], null, { repairBindings: true, refreshDimensions: true }).find(
        (e) => e.id === text.id,
      );
      if (fixed?.type === 'text') {
        // Labels of shapes and connectors stay centered where they are, and
        // other text keeps the edge it is aligned to.
        const wider = text.width - fixed.width;
        const x = text.textAlign === 'center' ? text.x + wider / 2 : text.textAlign === 'right' ? text.x + wider : text.x;
        const y = text.verticalAlign === 'middle' ? text.y + (text.height - fixed.height) / 2 : text.y;
        byId.set(text.id, { ...text, text: fixed.text, x, y, width: fixed.width, height: fixed.height } as RemoteExcalidrawElement);
      }
    }
    return restored.map((e) => byId.get(e.id)!);
  }

  private layOutAgain(ids: string[]): void {
    if (this.stopped) return;
    const scene = this.api.getSceneElementsIncludingDeleted() as unknown as RemoteExcalidrawElement[];
    const wanted = new Set(ids);
    const laidOut = new Map(this.layOut(scene.filter((e) => wanted.has(e.id))).map((e) => [e.id, e]));
    if (laidOut.size === 0) return;
    this.api.updateScene({
      elements: scene.map((e) => laidOut.get(e.id) ?? e) as never,
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }

  private sendElements(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const changed = this.synced.changes(this.api.getSceneElementsIncludingDeleted());
    if (changed.length === 0) return;
    // Batches stay well under the server's frame limit.
    for (let start = 0; start < changed.length; start += 500) {
      const batch = changed.slice(start, start + 500);
      if (!this.send({ type: 'update', elements: batch as unknown as SyncedElement[] })) return;
      this.synced.sent(batch);
    }
  }

  private sendNewFiles(files: BinaryFiles): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    for (const file of Object.values(files)) {
      if (this.knownFiles.has(file.id)) continue;
      if (file.dataURL.length > LIMITS.fileBytes) {
        this.knownFiles.add(file.id);
        this.api.setToast({ message: 'An image is too large to share (over 4 MB)', closable: true });
        continue;
      }
      const synced: SyncedFile = { id: file.id, mimeType: file.mimeType, dataURL: file.dataURL, created: file.created };
      if (this.send({ type: 'files', files: [synced] })) this.knownFiles.add(file.id);
    }
  }

  private requestMissingFiles(): void {
    const have = this.api.getFiles();
    const missing: string[] = [];
    for (const element of this.api.getSceneElements()) {
      if (element.type !== 'image' || !element.fileId) continue;
      if (have[element.fileId] || this.requestedFiles.has(element.fileId)) continue;
      this.requestedFiles.add(element.fileId);
      missing.push(element.fileId);
    }
    if (missing.length > 0) this.send({ type: 'file-request', ids: missing });
  }

  private setCollaborator(id: string, update: Partial<Collaborator>): void {
    const socketId = id as SocketId;
    this.collaborators.set(socketId, { ...this.collaborators.get(socketId), ...update, socketId });
  }

  private updateCollaborators(): void {
    this.api.updateScene({ collaborators: new Map(this.collaborators) });
  }

  private clearCollaborators(): void {
    this.collaborators.clear();
    this.updateCollaborators();
  }
}

export type { Peer };
