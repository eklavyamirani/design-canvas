// The collab server's SQL (server/src/store.ts, on Postgres), shared with the
// collaboration demo, which runs the same statements against the same schema
// (server/migrations) in Postgres compiled to WebAssembly in the browser
// (src/demo/db.ts). Plain strings: nothing here depends on a driver.

export const SQL = {
  createRoom: 'insert into rooms (id, created_by) values ($1, $2)',

  roomExists: 'select 1 from rooms where id = $1',

  loadElements: 'select data from room_elements where room_id = $1',

  // One statement per flush. The WHERE is wins() in SQL, so a slow flush can
  // never overwrite a newer element saved in between. Callers pass each id at
  // most once (ON CONFLICT can't update a row twice).
  saveElements: `insert into room_elements (room_id, id, version, version_nonce, data)
       select $1, e->>'id', (e->>'version')::bigint, (e->>'versionNonce')::bigint, e
       from jsonb_array_elements($2::jsonb) as e
       on conflict (room_id, id) do update
         set version = excluded.version, version_nonce = excluded.version_nonce, data = excluded.data
         where excluded.version > room_elements.version
            or (excluded.version = room_elements.version
                and excluded.version_nonce < room_elements.version_nonce)`,

  touchRoom: 'update rooms set updated_at = now() where id = $1',

  // The MCP's list_boards: rooms a person started, latest edits first.
  roomsCreatedBy: `select id, created_at, updated_at from rooms where created_by = $1
       order by updated_at desc limit $2`,

  fileIds: 'select id from room_files where room_id = $1',

  loadFiles: 'select id, mime_type, data_url, created from room_files where room_id = $1 and id = any($2)',

  // A file id is a hash of its content, so a second copy is the same file.
  saveFile: `insert into room_files (room_id, id, mime_type, data_url, created)
       values ($1, $2, $3, $4, $5) on conflict do nothing`,
} as const;
