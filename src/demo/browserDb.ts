import { DemoStore, type Migration } from './db';

// The demo's database in this browser: PGlite kept in IndexedDB, so the demo
// room is still there after a reload. Loaded only by the demo (a dynamic
// import), so the editor's other pages don't download Postgres.

// The collab server's own migration files, as they are in the repository.
const FILES = import.meta.glob('../../server/migrations/*.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

export const MIGRATIONS: Migration[] = Object.entries(FILES).map(([path, sql]) => ({
  name: path.split('/').pop() ?? path,
  sql,
}));

const DATABASE = 'design-canvas-demo';

// One database per page: opening it again (leaving the demo and coming back)
// reuses it rather than having two instances share the IndexedDB storage.
let opening: Promise<DemoStore> | null = null;

export function openBrowserStore(): Promise<DemoStore> {
  opening ??= (async () => {
    const { PGlite } = await import('@electric-sql/pglite');
    // Not relaxedDurability: a write resolves once it is in IndexedDB, so
    // "Start over" (which reloads the page straight after) and closing the
    // tab never lose one. Writes are batched, so this costs little.
    const db = await PGlite.create(`idb://${DATABASE}`);
    return DemoStore.open(db, MIGRATIONS, `IndexedDB “${DATABASE}”`);
  })().catch((error) => {
    opening = null;
    throw error;
  });
  return opening;
}
