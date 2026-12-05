import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { SyncedElement } from '../../shared/protocol.ts';
import { DemoStore, type Migration } from './db.ts';
import { SimPeer } from './peer.ts';
import { DemoServer } from './server.ts';

// The collab server's migrations, read as the browser bundle reads them.
const DIR = new URL('../../server/migrations/', import.meta.url);
const MIGRATIONS: Migration[] = readdirSync(DIR)
  .filter((name) => name.endsWith('.sql'))
  .map((name) => ({ name, sql: readFileSync(new URL(name, DIR), 'utf8') }));

const ROOM = 'room';

async function open(db = new PGlite()): Promise<DemoStore> {
  const store = await DemoStore.open(db, MIGRATIONS, 'memory');
  await store.createRoom(ROOM, 'demo');
  return store;
}

function element(id: string, version: number, versionNonce: number, x = 0): SyncedElement {
  return { id, type: 'rectangle', version, versionNonce, isDeleted: false, x };
}

describe('DemoStore (PGlite)', () => {
  it("has the collab server's tables, columns and keys", async () => {
    const store = await open();
    const columns = await store.peek<{ table_name: string; column_name: string; data_type: string }>(
      `select table_name, column_name, data_type from information_schema.columns
       where table_schema = 'public' and table_name like 'room%' order by table_name, ordinal_position`,
    );
    assert.deepEqual(
      columns.map((c) => `${c.table_name}.${c.column_name} ${c.data_type}`),
      [
        'room_elements.room_id text',
        'room_elements.id text',
        'room_elements.version bigint',
        'room_elements.version_nonce bigint',
        'room_elements.data jsonb',
        'room_files.room_id text',
        'room_files.id text',
        'room_files.mime_type text',
        'room_files.data_url text',
        'room_files.created bigint',
        'rooms.id text',
        'rooms.created_by text',
        'rooms.created_at timestamp with time zone',
        'rooms.updated_at timestamp with time zone',
      ],
    );
    assert.deepEqual(store.migrations, MIGRATIONS.map((m) => m.name).sort());
  });

  it('applies each migration once', async () => {
    const db = new PGlite();
    await DemoStore.open(db, MIGRATIONS, 'memory');
    const again = await DemoStore.open(db, MIGRATIONS, 'memory');
    assert.equal(again.statements.filter((s) => s.name === 'migration').length, 0);
  });

  it('keeps, per element, the version that wins, in SQL', async () => {
    const store = await open();
    await store.saveElements(ROOM, [element('a', 2, 50), element('b', 1, 10)]);
    // a: older; b: same version, lower nonce (wins); c: new.
    await store.saveElements(ROOM, [element('a', 1, 0, 99), element('b', 1, 5, 7), element('c', 1, 1)]);
    const saved = new Map((await store.loadElements(ROOM)).map((e) => [e.id, e]));
    assert.deepEqual(
      [...saved.values()].map((e) => [e.id, e.version, e.versionNonce]).sort(),
      [
        ['a', 2, 50],
        ['b', 1, 5],
        ['c', 1, 1],
      ],
    );
    assert.equal(saved.get('a')?.x, 0, 'the older version did not overwrite it');
    const write = store.statements.filter((s) => s.name === 'saveElements').at(-1);
    assert.equal(write?.sent, 3);
    assert.equal(write?.rows, 2, 'the WHERE skipped the stale one');
    assert.match(write?.params[1] ?? '', /3 elements as jsonb/);
  });

  it('keeps files, and starting the room over removes everything in it', async () => {
    const store = await open();
    await store.saveElements(ROOM, [element('a', 1, 1)]);
    const file = { id: 'f', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA', created: 1 };
    await store.saveFile(ROOM, file);
    await store.saveFile(ROOM, file);
    assert.deepEqual(await store.loadFiles(ROOM, await store.fileIds(ROOM)), [file]);
    await store.resetRoom(ROOM);
    assert.equal(await store.roomExists(ROOM), false);
    assert.equal((await store.peek('select 1 from room_elements')).length, 0);
    assert.equal((await store.peek('select 1 from room_files')).length, 0);
  });
});

describe('DemoServer with a DemoStore', () => {
  it('writes accepted edits in batches, and a new server loads them', async () => {
    const db = new PGlite();
    const store = await open(db);
    const server = new DemoServer({ latencyMs: 1 });
    await server.open(store, ROOM);
    const you = new SimPeer({ id: 'you', name: 'You' }, server);
    await new Promise((resolve) => setTimeout(resolve, 20));
    you.add([element('a', 1, 1)]);
    you.edit(new Map([['a', { x: 40 }]]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.pendingWrites, 1, 'one element waiting, at its newest version');
    await server.flush();
    assert.equal(server.pendingWrites, 0);
    server.stop();

    const later = new DemoServer({ latencyMs: 1 });
    await later.open(store, ROOM);
    assert.equal(later.elements.get('a')?.version, 2);
    assert.equal(later.elements.get('a')?.x, 40);
    later.stop();
  });
});
