import pg from 'pg';
import type { SyncedElement, SyncedFile } from '../../shared/protocol.ts';
import { SQL } from '../../shared/sql.ts';
import { wins } from './merge.ts';

export type RoomInfo = { id: string; createdAt: string; updatedAt: string };

// Where rooms live between sessions. Postgres in the platform (DATABASE_URL);
// memory for local development and tests.
export interface Store {
  // Where rooms are kept, for the startup log; throws if unreachable.
  describe(): Promise<string>;
  createRoom(id: string, createdBy: string): Promise<void>;
  roomExists(id: string): Promise<boolean>;
  // Rooms createdBy started, most recently edited first.
  roomsCreatedBy(createdBy: string, limit: number): Promise<RoomInfo[]>;
  loadElements(roomId: string): Promise<SyncedElement[]>;
  // Keeps, per element, whichever of the stored and the given one wins.
  saveElements(roomId: string, elements: SyncedElement[]): Promise<void>;
  fileIds(roomId: string): Promise<string[]>;
  loadFiles(roomId: string, ids: string[]): Promise<SyncedFile[]>;
  saveFile(roomId: string, file: SyncedFile): Promise<void>;
  close(): Promise<void>;
}

type MemoryRoom = {
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  elements: Map<string, SyncedElement>;
  files: Map<string, SyncedFile>;
};

export class MemoryStore implements Store {
  private rooms = new Map<string, MemoryRoom>();

  async describe(): Promise<string> {
    return 'memory';
  }

  async createRoom(id: string, createdBy: string): Promise<void> {
    const now = new Date().toISOString();
    if (!this.rooms.has(id)) {
      this.rooms.set(id, { createdBy, createdAt: now, updatedAt: now, elements: new Map(), files: new Map() });
    }
  }

  async roomExists(id: string): Promise<boolean> {
    return this.rooms.has(id);
  }

  async roomsCreatedBy(createdBy: string, limit: number): Promise<RoomInfo[]> {
    return [...this.rooms.entries()]
      .filter(([, room]) => room.createdBy === createdBy)
      .sort(([, a], [, b]) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map(([id, room]) => ({ id, createdAt: room.createdAt, updatedAt: room.updatedAt }));
  }

  async loadElements(roomId: string): Promise<SyncedElement[]> {
    return [...(this.rooms.get(roomId)?.elements.values() ?? [])];
  }

  async saveElements(roomId: string, elements: SyncedElement[]): Promise<void> {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`no room ${roomId}`);
    for (const element of elements) {
      if (wins(element, room.elements.get(element.id))) room.elements.set(element.id, element);
    }
    room.updatedAt = new Date().toISOString();
  }

  async fileIds(roomId: string): Promise<string[]> {
    return [...(this.rooms.get(roomId)?.files.keys() ?? [])];
  }

  async loadFiles(roomId: string, ids: string[]): Promise<SyncedFile[]> {
    const files = this.rooms.get(roomId)?.files;
    return ids.flatMap((id) => files?.get(id) ?? []);
  }

  async saveFile(roomId: string, file: SyncedFile): Promise<void> {
    this.rooms.get(roomId)?.files.set(file.id, file);
  }

  async close(): Promise<void> {}
}

export class PgStore implements Store {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    // Idle connections stay open: no reconnect on the next edit, and the
    // platform's verify sees which role the app connects as.
    this.pool = new pg.Pool({ connectionString, max: 5, idleTimeoutMillis: 0 });
  }

  async describe(): Promise<string> {
    const { rows } = await this.pool.query<{ db: string; role: string }>(
      'select current_database() as db, current_user as role',
    );
    return `postgres database ${rows[0].db} as ${rows[0].role}`;
  }

  async createRoom(id: string, createdBy: string): Promise<void> {
    await this.pool.query(SQL.createRoom, [id, createdBy]);
  }

  async roomExists(id: string): Promise<boolean> {
    const result = await this.pool.query(SQL.roomExists, [id]);
    return result.rowCount === 1;
  }

  async roomsCreatedBy(createdBy: string, limit: number): Promise<RoomInfo[]> {
    const result = await this.pool.query<{ id: string; created_at: Date; updated_at: Date }>(SQL.roomsCreatedBy, [
      createdBy,
      limit,
    ]);
    return result.rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    }));
  }

  async loadElements(roomId: string): Promise<SyncedElement[]> {
    const result = await this.pool.query<{ data: SyncedElement }>(SQL.loadElements, [roomId]);
    return result.rows.map((row) => row.data);
  }

  async saveElements(roomId: string, elements: SyncedElement[]): Promise<void> {
    if (elements.length === 0) return;
    // SQL.saveElements: one statement per flush, wins() in its WHERE.
    await this.pool.query(SQL.saveElements, [roomId, JSON.stringify(elements)]);
    await this.pool.query(SQL.touchRoom, [roomId]);
  }

  async fileIds(roomId: string): Promise<string[]> {
    const result = await this.pool.query<{ id: string }>(SQL.fileIds, [roomId]);
    return result.rows.map((row) => row.id);
  }

  async loadFiles(roomId: string, ids: string[]): Promise<SyncedFile[]> {
    if (ids.length === 0) return [];
    const result = await this.pool.query<{ id: string; mime_type: string; data_url: string; created: string }>(
      SQL.loadFiles,
      [roomId, ids],
    );
    return result.rows.map((row) => ({
      id: row.id,
      mimeType: row.mime_type,
      dataURL: row.data_url,
      created: Number(row.created),
    }));
  }

  async saveFile(roomId: string, file: SyncedFile): Promise<void> {
    await this.pool.query(SQL.saveFile, [roomId, file.id, file.mimeType, file.dataURL, file.created]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
