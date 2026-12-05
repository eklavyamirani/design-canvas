import { useEffect, useState } from 'react';
import type { DemoStore, Statement } from './db';
import type { DemoServer } from './server';

// "Behind the scenes", Database: the demo room's tables as they are in the
// database in this browser (the collab server's schema), the statements the
// room ran against them, and a box to query them.

type Table = 'rooms' | 'room_elements' | 'room_files';

const TABLES: { name: Table; sql: string }[] = [
  { name: 'rooms', sql: 'select id, created_by, created_at, updated_at from rooms order by created_at' },
  {
    name: 'room_elements',
    sql: `select room_id, id, version, version_nonce, data from room_elements order by version desc, id`,
  },
  {
    name: 'room_files',
    sql: 'select room_id, id, mime_type, data_url, created from room_files order by created desc',
  },
];

const EXAMPLE = `select id, version, version_nonce,
       data->>'type' as type, data->>'isDeleted' as deleted
from room_elements
order by version desc
limit 20`;

type Rows = { fields: string[]; rows: Record<string, unknown>[] };

export default function DatabaseTab({
  store,
  storeError,
  server,
  paused,
}: {
  store: DemoStore | null;
  storeError: string | null;
  server: DemoServer;
  paused: boolean;
}) {
  if (!store) {
    return (
      <div className="dbg-body">
        <p className="demo-empty dbg-pad dbg-top">
          {storeError
            ? `The database in this browser didn’t open (${storeError}), so this room is in memory only.`
            : 'In this build the demo keeps its room in memory. The public build keeps it in Postgres running in the browser, with the collab server’s schema, and shows its tables here.'}
        </p>
      </div>
    );
  }
  return <Database store={store} server={server} paused={paused} />;
}

function Database({ store, server, paused }: { store: DemoStore; server: DemoServer; paused: boolean }) {
  const [table, setTable] = useState<Table>('room_elements');
  const [counts, setCounts] = useState<Record<Table, number> | null>(null);
  const [data, setData] = useState<Rows | null>(null);
  const [, tick] = useState(0);

  // Read the tables again every second (not logged as statements).
  useEffect(() => {
    if (paused) return;
    let live = true;
    const read = async () => {
      const [rooms, elements, files] = await Promise.all(
        TABLES.map(({ name }) => store.peek<{ n: number }>(`select count(*)::int as n from ${name}`)),
      );
      const sql = TABLES.find((candidate) => candidate.name === table)!.sql;
      const rows = await store.peek<Record<string, unknown>>(`${sql} limit 100`);
      if (!live) return;
      setCounts({ rooms: rooms[0].n, room_elements: elements[0].n, room_files: files[0].n });
      setData({ fields: rows.length > 0 ? Object.keys(rows[0]) : [], rows });
      tick((n) => n + 1);
    };
    void read();
    const timer = window.setInterval(() => void read(), 1000);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [store, table, paused]);

  return (
    <div className="dbg-body">
      <section className="dbg-section">
        <p className="dbg-note dbg-flat">
          Postgres (PGlite, compiled to WebAssembly) running in this tab, kept in {store.where}. Same schema as the
          collab server: its migration{store.migrations.length === 1 ? '' : 's'}{' '}
          {store.migrations.map((name) => (
            <code key={name}>{name}</code>
          ))}
          , and the same SQL. Edits are written in batches every half second, as on the server.
        </p>
        <p className="dbg-flat">
          {server.pendingWrites > 0 ? (
            <span className="dbg-state flying">{server.pendingWrites} edit{server.pendingWrites === 1 ? '' : 's'} waiting to be written</span>
          ) : (
            <span className="dbg-state same">everything written</span>
          )}
          {server.lastFlush && (
            <span className="dbg-muted">
              {' '}
              · last batch {server.lastFlush.count} element{server.lastFlush.count === 1 ? '' : 's'},{' '}
              {ago(server.lastFlush.at)}
              {server.lastFlush.error && <span className="dbg-verdict lost"> failed: {server.lastFlush.error}</span>}
            </span>
          )}
        </p>
      </section>

      <section className="dbg-section">
        <div className="dbg-segment" role="tablist" aria-label="Table">
          {TABLES.map(({ name }) => (
            <button key={name} type="button" role="tab" aria-selected={table === name} onClick={() => setTable(name)}>
              {name} <span className="dbg-muted">{counts?.[name] ?? '…'}</span>
            </button>
          ))}
        </div>
        {data && <RowTable data={data} empty={`No rows in ${table}.`} />}
      </section>

      <Statements store={store} />
      <Console store={store} />
    </div>
  );
}

function Statements({ store }: { store: DemoStore }) {
  const [open, setOpen] = useState<number | null>(null);
  const list = store.statements
    .filter((statement) => statement.name !== 'touchRoom')
    .slice(-40)
    .reverse();
  return (
    <section className="dbg-section">
      <h4>Statements the room ran</h4>
      {list.length === 0 ? (
        <p className="dbg-muted">None yet.</p>
      ) : (
        <ol className="dbg-statements">
          {list.map((statement) => (
            <li key={statement.seq} className={statement.error ? 'failed' : undefined}>
              <button
                type="button"
                className="dbg-statement-head"
                aria-expanded={open === statement.seq}
                onClick={() => setOpen(open === statement.seq ? null : statement.seq)}
              >
                <span className="dbg-time">{clock(statement.at)}</span>
                <code>{statement.name}</code>
                <span className="dbg-summary">{outcome(statement)}</span>
                <span className="dbg-state">{statement.ms.toFixed(1)} ms</span>
              </button>
              {open === statement.seq && (
                <div className="dbg-detail">
                  <pre className="dbg-json dbg-sql">{statement.sql.replace(/^ {7}/gm, '  ')}</pre>
                  {statement.params.length > 0 && (
                    <ol className="dbg-params">
                      {statement.params.map((param, index) => (
                        <li key={index}>
                          <code>${index + 1}</code> {param}
                        </li>
                      ))}
                    </ol>
                  )}
                  {statement.name === 'saveElements' && (
                    <p className="dbg-note">
                      The <code>where</code> is the merge rule in SQL: a row is replaced only by a higher version, or
                      the same version with a lower versionNonce, so a slow write can never overwrite a newer one.
                    </p>
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function Console({ store }: { store: DemoStore }) {
  const [sql, setSql] = useState(EXAMPLE);
  const [result, setResult] = useState<(Rows & { affected?: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    try {
      setError(null);
      setResult(await store.console(sql));
    } catch (failure) {
      setResult(null);
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <section className="dbg-section">
      <h4>Query</h4>
      <textarea
        className="dbg-query"
        value={sql}
        spellCheck={false}
        rows={5}
        aria-label="SQL"
        onChange={(event) => setSql(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) void run();
        }}
      />
      <div className="dbg-query-actions">
        <button type="button" className="dbg-button" onClick={() => void run()}>
          Run
        </button>
        <span className="dbg-muted">⌘/Ctrl + Enter. It runs against this browser’s copy only.</span>
      </div>
      {error && <p className="dbg-verdict lost">{error}</p>}
      {result &&
        (result.fields.length > 0 ? (
          <RowTable data={result} empty="No rows." />
        ) : (
          <p className="dbg-muted">Done{result.affected !== undefined ? `: ${result.affected} rows` : ''}.</p>
        ))}
    </section>
  );
}

function RowTable({ data, empty }: { data: Rows; empty: string }) {
  const [open, setOpen] = useState<number | null>(null);
  if (data.rows.length === 0) return <p className="dbg-muted">{empty}</p>;
  return (
    <div className="dbg-scroll dbg-rows">
      <table className="dbg-table">
        <thead>
          <tr>
            {data.fields.map((field) => (
              <th key={field}>{field}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row, index) => (
            <tr key={index} onClick={() => setOpen(open === index ? null : index)} className={open === index ? 'focus' : undefined}>
              {data.fields.map((field) => (
                <td key={field} className={open === index ? 'dbg-cell-open' : 'dbg-cell'}>
                  {cell(row[field], open === index)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function cell(value: unknown, open: boolean): string {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return value.toISOString();
  const text = typeof value === 'object' ? JSON.stringify(value, null, open ? 2 : undefined) : String(value);
  if (open) return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

function outcome(statement: Statement): string {
  if (statement.error) return `failed: ${statement.error}`;
  switch (statement.name) {
    case 'saveElements': {
      const sent = statement.sent ?? statement.rows;
      const kept = sent - statement.rows;
      return `${statement.rows} of ${sent} element${sent === 1 ? '' : 's'} written${kept > 0 ? `, ${kept} kept back by the WHERE (not newer)` : ''}`;
    }
    case 'loadElements':
      return `${statement.rows} element${statement.rows === 1 ? '' : 's'} loaded`;
    case 'migration':
      return `applied ${statement.params[0]}`;
    case 'reset':
      return 'room started over (demo only)';
    case 'console':
      return statement.sql.split('\n')[0].slice(0, 60);
    default:
      return `${statement.rows} row${statement.rows === 1 ? '' : 's'}`;
  }
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function ago(at: number): string {
  const seconds = Math.round((Date.now() - at) / 1000);
  return seconds < 2 ? 'just now' : `${seconds} s ago`;
}
