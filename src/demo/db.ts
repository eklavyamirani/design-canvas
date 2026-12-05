import type { PGlite } from '@electric-sql/pglite';
import type { SyncedElement, SyncedFile } from '../../shared/protocol.ts';
import { SQL } from '../../shared/sql.ts';

// The collaboration demo's database: the collab server's own schema
// (server/migrations) and statements (shared/sql.ts), run in PGlite, Postgres
// compiled to WebAssembly, in this browser. Nothing leaves the browser.
//
// Like server/src/store.ts's PgStore, with two differences: migrations run
// here, as the page opens (the server's are run by the platform, as the
// database owner, with an advisory lock and grants to a runtime role, none of
// which a single-user database in one tab needs), and every statement is
// logged for "Behind the scenes".

export type Migration = { name: string; sql: string };

export type Statement = {
  seq: number;
  at: number;
  // The SQL constant it ran, or what else it was.
  name: keyof typeof SQL | 'migration' | 'reset' | 'console';
  sql: string;
  // Parameters as shown: long ones summarised.
  params: string[];
  // Rows written, for a write; rows returned, for a read.
  rows: number;
  ms: number;
  // saveElements: how many elements it was given (rows < sent: the WHERE
  // kept the stored version of the rest).
  sent?: number;
  error?: string;
};

const STATEMENTS_KEPT = 200;

export class DemoStore {
  readonly statements: Statement[] = [];
  readonly migrations: string[] = [];
  // Where the database lives, for people.
  readonly where: string;
  private db: PGlite;
  private nextSeq = 1;

  constructor(db: PGlite, where: string) {
    this.db = db;
    this.where = where;
  }

  static async open(db: PGlite, migrations: Migration[], where: string): Promise<DemoStore> {
    const store = new DemoStore(db, where);
    await store.migrate(migrations);
    return store;
  }

  // As server/src/migrate.ts: each file once, in order, in a transaction.
  private async migrate(migrations: Migration[]): Promise<void> {
    await this.db.exec(`create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`);
    const done = new Set(
      (await this.db.query<{ name: string }>('select name from schema_migrations')).rows.map((row) => row.name),
    );
    for (const migration of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
      if (!done.has(migration.name)) {
        const started = performance.now();
        await this.db.transaction(async (tx) => {
          await tx.exec(migration.sql);
          await tx.query('insert into schema_migrations (name) values ($1)', [migration.name]);
        });
        this.log('migration', migration.sql, [migration.name], 0, started);
      }
      this.migrations.push(migration.name);
    }
  }

  async createRoom(id: string, createdBy: string): Promise<void> {
    await this.run('createRoom', SQL.createRoom, [id, createdBy]);
  }

  async roomExists(id: string): Promise<boolean> {
    return (await this.run('roomExists', SQL.roomExists, [id])).rows.length === 1;
  }

  async loadElements(roomId: string): Promise<SyncedElement[]> {
    return (await this.run<{ data: SyncedElement }>('loadElements', SQL.loadElements, [roomId])).rows.map(
      (row) => row.data,
    );
  }

  async saveElements(roomId: string, elements: SyncedElement[]): Promise<void> {
    if (elements.length === 0) return;
    await this.run('saveElements', SQL.saveElements, [roomId, JSON.stringify(elements)], elements.length);
    await this.run('touchRoom', SQL.touchRoom, [roomId]);
  }

  async fileIds(roomId: string): Promise<string[]> {
    return (await this.run<{ id: string }>('fileIds', SQL.fileIds, [roomId])).rows.map((row) => row.id);
  }

  async loadFiles(roomId: string, ids: string[]): Promise<SyncedFile[]> {
    if (ids.length === 0) return [];
    const result = await this.run<{ id: string; mime_type: string; data_url: string; created: number | string }>(
      'loadFiles',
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
    await this.run('saveFile', SQL.saveFile, [roomId, file.id, file.mimeType, file.dataURL, file.created]);
  }

  // The demo only: start the room over. Its elements and files go with it
  // (on delete cascade). The collab server never deletes a room.
  async resetRoom(id: string): Promise<void> {
    await this.run('reset', 'delete from rooms where id = $1', [id]);
  }

  // Anything typed into "Behind the scenes". The last statement's rows.
  async console(sql: string): Promise<{ fields: string[]; rows: Record<string, unknown>[]; affected?: number }> {
    const started = performance.now();
    try {
      const results = await this.db.exec(sql);
      const last = results.at(-1);
      const rows = (last?.rows ?? []) as Record<string, unknown>[];
      this.log('console', sql, [], last?.affectedRows ?? rows.length, started);
      return { fields: last?.fields.map((field) => field.name) ?? [], rows, affected: last?.affectedRows };
    } catch (error) {
      this.log('console', sql, [], 0, started, undefined, message(error));
      throw error;
    }
  }

  // Reads for "Behind the scenes" itself: not logged, so looking doesn't
  // bury the statements the room ran.
  async peek<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).rows;
  }

  private async run<T>(name: Statement['name'], sql: string, params: unknown[], sent?: number) {
    const started = performance.now();
    try {
      const result = await this.db.query<T>(sql, params);
      const write = /^\s*(insert|update|delete)/i.test(sql);
      this.log(name, sql, params, write ? (result.affectedRows ?? 0) : result.rows.length, started, sent);
      return result;
    } catch (error) {
      this.log(name, sql, params, 0, started, sent, message(error));
      throw error;
    }
  }

  private log(
    name: Statement['name'],
    sql: string,
    params: unknown[],
    rows: number,
    started: number,
    sent?: number,
    error?: string,
  ): void {
    this.statements.push({
      seq: this.nextSeq++,
      at: Date.now(),
      name,
      sql,
      params: params.map(summarise),
      rows,
      ms: performance.now() - started,
      sent,
      error,
    });
    if (this.statements.length > STATEMENTS_KEPT) this.statements.shift();
  }
}

function summarise(value: unknown): string {
  if (Array.isArray(value)) return `{${value.map(String).join(',')}}`;
  const text = String(value);
  if (text.startsWith('[') && text.length > 120) {
    try {
      const list = JSON.parse(text) as unknown[];
      return `[${list.length} element${list.length === 1 ? '' : 's'} as jsonb, ${(text.length / 1024).toFixed(1)} KB]`;
    } catch {
      // Not JSON: shortened below.
    }
  }
  return text.length > 120 ? `${text.slice(0, 60)}… (${text.length} characters)` : text;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
