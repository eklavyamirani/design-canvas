# design-canvas

A whiteboard for sketching diagrams, built on
[Excalidraw](https://github.com/excalidraw/excalidraw) with Vite and React.
It comes in two builds:

- **Public, solo** at <https://github.ekkylab.uk/design-canvas/> (GitHub
  Pages). Drawings stay in your browser: the scene is saved to IndexedDB as
  you draw and restored on the next visit. Nothing is uploaded. **Collaborate**
  opens the platform build and takes the current drawing along.
- **Shared rooms** at <https://canvas.app.ekkylab.uk/>, on the
  [app platform](https://github.com/eklavyamirani/app-platform) behind its
  sign-in (app-platform record 0050). **Share** turns the drawing into a room
  at `/r/<id>`; anyone signed in to the platform with the link can join and
  draw along, with live cursors. Rooms are saved in Postgres.

Clearing site data for `github.ekkylab.uk` deletes the solo drawing. That
storage is shared with every other app on the domain, so export anything you
want to keep (menu: *Save to…*, *Open*). Excalidraw's fonts are copied into
the build (`scripts/copy-fonts.mjs`) and served from the same origin; there is
no runtime CDN.

## How rooms sync

For an interactive walk-through of the registers, the merge rule and the
messages, with real payloads, see
<https://github.ekkylab.uk/design-canvas/how-sync-works/>
(`public/how-sync-works/index.html`, a standalone page in the Pages build).

`src/collab/Collab.ts` (editor) and `server/` (collab server) exchange the
messages in `shared/protocol.ts` over a WebSocket at `/collab/rooms/<id>/ws`.
Both sides merge with Excalidraw's own rule (`wins`: the higher `version`,
then the lower `versionNonce`), so everyone converges whatever order edits
arrive in. The server keeps open rooms in memory, relays the edits that win,
and saves them to Postgres in batches with the same rule in SQL. Each editor
sends only elements newer than what the server is known to have, so nothing
echoes back. Cursors are relayed, not stored; images are stored per room and
fetched when an editor lacks them.

The server trusts the platform's sign-in headers (`X-Auth-Request-User`,
`-Preferred-Username`, `-Email`; Traefik replaces client copies) and accepts
WebSockets and new rooms only from its own origin (`ALLOWED_ORIGIN`).

## Collaboration demo

`?demo` (menu: *Collaboration demo*, which takes a copy of the current
drawing) shows rooms at work with nobody else signed in, in either build.
Everything runs in the tab, and nothing is sent anywhere. `src/demo/server.ts`
simulates the collab server (the same merge rule as `server/`, with an
adjustable network delay), and the editor talks to it through the real
`Collab` class. Three simulated people join: Maya edits (she moves and
recolours your shapes and adds notes; she can be told to go for whatever you
select, or cut off to edit offline and merge on reconnecting), Priya follows
your cursor, and Sam looks around with the laser pointer. The demo panel shows
whether every copy of the drawing (yours, the server's, each person's) has
converged, and lists concurrent edits to the same element with which one was
kept and why.

In the Pages build (and plain `npm run dev`), the demo's server keeps the
room in Postgres running in the browser:
[PGlite](https://pglite.dev) (Postgres compiled to WebAssembly), stored in
the browser's IndexedDB (`design-canvas-demo`), so the room is still there
after a reload and never leaves the browser. It is the collab server's schema
and SQL, not a copy of them: the page runs the migrations in
`server/migrations/` and the statements in `shared/sql.ts`, which
`server/src/store.ts` runs on the real database, and writes edits in batches
every half second, as the server does. Starting the demo from the menu starts
the room over from the drawing; *Start over with an empty room* empties it.
PGlite is loaded only by the demo (about 3.5 MB compressed, once); if it can't
open (a private window that blocks IndexedDB, say), the demo keeps the room in
memory instead and says so. The platform build keeps the demo's room in
memory and leaves PGlite out, so its CSP needn't allow WebAssembly.

**Behind the scenes** (a button in the demo panel, or `?demo&debug` to open it
straight away) shows what the demo's server sees, read from it directly:

- **Messages**: every message on each link as it was sent, with the network
  drawn above it (messages in flight move along the links; a cut link holds
  them). An edit the server received says what it did with each element (kept
  or dropped, the rule that decided, whether it was concurrent) and whom it
  relayed it to; opened, it shows the message's JSON, with the fields the merge
  reads first.
- **Server document**: the room as the server holds it, one row per element
  with its `version`, `versionNonce` and writer, as a table or as JSON. An
  element (clicked there, or selected on the canvas) shows every copy of it
  (yours, the server's, each person's) and every edit to it that reached the
  server, kept or dropped.
- **Database**: the room's tables (`rooms`, `room_elements`, `room_files`) as
  they are in the database, every statement the room ran against them (a
  batch write says how many elements it wrote and how many the `where` kept
  back as not newer), and a box to run SQL of your own against this browser's
  copy.

Pause freezes all three, to talk through a moment.

## Sticky notes, columns and the Apple Pencil

Notes and Kanban boards are plain Excalidraw elements (`shared/board.ts`), so
they sync, undo and export like any drawing:

- **Sticky** (top right) adds a note in the middle of the view, or at the end
  of the selected column. Double-click it to type.
- **Columns** adds *To do / Doing / Done* (or one more column). A column is a
  frame: drag a note into it to move the card.
- **The Pencil draws, a finger selects.** On an iPad the Pencil switches the
  selection or hand tool to the pen before its stroke starts, and a finger
  switches back (`src/board/useBoard.tsx`). Other tools, such as the eraser,
  stay as chosen. A mouse and keyboard work as before.
- **Handwriting on a note** joins the note's group (`src/board/ink.ts`), so it
  moves, copies and deletes with the note.

## Claude's connector

The collab server is also an MCP server at `/mcp` (`server/src/mcp.ts`), so
Claude can read and edit boards while you talk to it. Its edits go through the
open room like an editor's, so every screen showing the board updates live.
Tools: `list_boards` (the boards you started), `read_board`, `view_board`,
`create_board`, `draw_diagram`, `add_elements`, `import_excalidraw`,
`update_diagram`, `delete_from_diagram`, `add_notes`, `update_note`,
`move_note`, `delete_note`, `add_columns`, `rename_column`. Claude can open any board whose link you give it.

- **Diagrams** (`server/src/diagram.ts`) are ordinary shapes, with arrows bound
  to them. Claude gives `draw_diagram` nodes and edges; nodes without a position
  are laid out by [dagre](https://github.com/dagrejs/dagre), below what is on
  the board. `read_board` returns the same graph for any diagram whose arrows
  are attached to its shapes, whoever drew it. Connectors follow what Claude
  moves, and go with what it deletes. A group is a frame, so it is listed as a
  column too.
- **Wiring:** an edge takes a color, and `via`, waypoints that it keeps when
  shapes move. `draw_diagram` and `update_diagram` return warnings that name
  connectors running through a shape they don't join.
- **Free drawing** (`server/src/drawing.ts`): `add_elements` puts shapes, lines
  and text exactly where Claude says, for what isn't a graph. With `group` they
  are one drawing, which `read_board` lists as such, only counting the pieces
  if there are many.
- **Excalidraw files** (`server/src/import.ts`): `import_excalidraw` adds one to
  a board, and never replaces what is there. Images, embeds and links other
  than http(s) are left out. A request is at most 1 MB.
- **Pictures:** `view_board` draws text in Excalifont
  (`server/fonts/`, made by `server/scripts/merge-font.py`), whatever font the
  board uses. Scripts the font lacks, such as CJK, are gaps in the picture.
- **Handwriting** isn't transcribed. `read_board` sends a picture of each
  handwritten note (`server/src/render.ts` draws strokes as Excalidraw does),
  and Claude reads it.
- **Sign-in** is the platform's Pocket ID, as for the other apps' connectors
  (app-platform records 0193 and 0214). Claude sends a bearer token, which
  `server/src/auth.ts` checks for issuer, audience `APP_URL/mcp`, expiry and
  membership of `MCP_ALLOWED_GROUPS`. The platform routes `/mcp` past its
  sign-in and removes the identity headers there.
- **Off by default:** without `APP_URL`, `OIDC_ISSUER` and
  `MCP_ALLOWED_GROUPS`, `/mcp` answers 404.
- **Adding it:** in Claude, add a custom connector with the URL
  `https://canvas.app.ekkylab.uk/mcp`.
- **Text layout:** Claude's text arrives unwrapped, or wrapped by estimate
  (`server/src/text.ts`). Each editor wraps it with the real font (`layOut` in
  `src/collab/Collab.ts`).

Locally, `cd server && npm run dev:claude` runs the collab server with the
connector and a stand-in Pocket ID, and prints a token for the user `dev`:

```sh
claude mcp add --transport http canvas-dev http://localhost:8787/mcp --header "Authorization: Bearer <token>"
```

## Commands

```sh
npm install
npm run dev          # solo editor, http://localhost:5173
npm run check        # type-check
npm run build        # static site in dist/

# rooms, locally: the collab server on :8787 (in memory without DATABASE_URL)
(cd server && npm install && npm run dev)
npm run dev:collab   # editor with rooms; everyone is the user "dev"

cd server
npm run check && npm test       # TEST_DATABASE_URL=<runtime role URL> to test on Postgres
DATABASE_URL=<owner URL> DATABASE_RUNTIME_ROLE=<role> npm run migrate
```

## Deploy

- **Pages** (`.github/workflows/deploy.yml`): every push to `main`
  type-checks, tests the server against Postgres, builds and deploys. Pull
  requests run the same checks without deploying. The base path
  (`/design-canvas`) comes from Pages through `BASE_PATH`. The repository
  variable `CANVAS_URL` (e.g. `https://canvas.app.ekkylab.uk/`) turns on the
  Collaborate button; without it the Pages build is solo only.
- **Platform** (`.github/workflows/platform-images.yml`): pushes to `main` (and
  pull requests labelled `preview`) build `canvas-web` (`deploy/web.Dockerfile`)
  and `canvas-collab` (`server/Dockerfile`) into the platform's registry,
  tagged by commit SHA. A release is promoted in app-platform
  (`scripts/promote azure canvas <sha>`), whose migrate Job runs the collab
  image with `--migrate` first.
