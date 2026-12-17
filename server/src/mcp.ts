import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  bounds,
  STICKY_COLORS,
  stickyParts,
  summarize,
  type BoardElement,
  type StickyColor,
} from '../../shared/board.ts';
import { ROOM_ID, type SyncedElement } from '../../shared/protocol.ts';
import { AccessCheck, AuthError, MCP_PATH, METADATA_PATH, type Caller, type McpSettings } from './auth.ts';
import * as Board from './board.ts';
import { toPng } from './render.ts';
import type { Room, Rooms } from './rooms.ts';

// Claude's connector: Streamable HTTP, stateless, at APP_URL/mcp. Claude signs
// in through the platform's Pocket ID (auth.ts). Edits go through the open
// room like an editor's (Room.apply), so everyone in the room sees them live.

const MAX_BODY = 1024 * 1024;
// Pictures of handwritten notes sent with read_board, at most.
const MAX_NOTE_IMAGES = 8;

const INSTRUCTIONS = `The owner's boards on Design Canvas: an Excalidraw whiteboard with sticky notes, Kanban columns (frames) and handwriting from an Apple Pencil. Each board is a shared room at a URL like ${'<app>/r/<id>'}; pass that URL or the id as "board".
Start with list_boards, or the board URL the owner gives you, then read_board: it lists columns with their notes in order, notes outside columns, and other text. Notes written by hand come back as pictures as well: read the handwriting from them, and call view_board to see the whole canvas or one note close up.
Changes appear live on every screen showing the board. Keep notes short, like a sticky note. Note ids come from read_board.`;

const colorEnum = z.enum(Object.keys(STICKY_COLORS) as [StickyColor, ...StickyColor[]]);

function roomIdFrom(board: string): string {
  const trimmed = board.trim();
  const id = /\/r\/([A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(trimmed)?.[1] ?? trimmed;
  if (!ROOM_ID.test(id)) throw new Board.BoardError(`"${board}" is not a board URL or id. Use list_boards.`);
  return id;
}

type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const json = (value: unknown): Content => ({ type: 'text', text: JSON.stringify(value, null, 1) });

function scene(room: Room): SyncedElement[] {
  return [...room.elements.values()];
}

export function buildServer({ rooms, caller, appUrl }: { rooms: Rooms; caller: Caller; appUrl: string }): McpServer {
  const server = new McpServer({ name: 'design-canvas', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  const boardUrl = (id: string) => `${appUrl}/r/${id}`;

  const open = async <T>(board: string, fn: (room: Room) => T): Promise<T> => {
    const id = roomIdFrom(board);
    if (!(await rooms.exists(id))) throw new Board.BoardError(`No board ${id}. Use list_boards.`);
    return rooms.use(id, fn);
  };

  // Runs a tool; a BoardError is the tool's answer, anything else a failure.
  const run =
    <A>(fn: (args: A) => Promise<Content[]>) =>
    async (args: A) => {
      try {
        return { content: await fn(args) };
      } catch (error) {
        if (error instanceof Board.BoardError) return { content: [json({ error: error.message })], isError: true };
        throw error;
      }
    };

  const edit = (board: string, change: (elements: SyncedElement[]) => BoardElement[]) =>
    open(board, (room) => {
      const changed = change(scene(room));
      const refused = room.apply(changed as unknown as SyncedElement[]);
      if (refused > 0) throw new Board.BoardError('The board is full (element limit reached).');
      return changed;
    });

  const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const board = z.string().min(1).max(300).describe('The board: its URL (…/r/<id>) or id');

  server.registerTool(
    'list_boards',
    {
      description: 'Boards the owner started, most recently edited first, with their columns and how many notes each has.',
      inputSchema: {},
      annotations: READ,
    },
    run(async () => {
      const list = await rooms.createdBy(caller.sub, 30);
      const boards = [];
      for (const info of list) {
        const summary = await rooms.use(info.id, (room) => summarize(scene(room) as unknown as BoardElement[]));
        boards.push({
          id: info.id,
          url: boardUrl(info.id),
          updatedAt: info.updatedAt,
          title: summary.texts[0]?.text.slice(0, 80) ?? null,
          columns: summary.columns.map((c) => `${c.name} (${c.notes.length})`),
          notesOutsideColumns: summary.notes.length,
        });
      }
      return [json({ boards, note: 'Boards shared with the owner by link are not listed; ask for the link.' })];
    }),
  );

  server.registerTool(
    'read_board',
    {
      description:
        'Everything on a board: its columns with their notes top to bottom, notes outside columns, other text, and how much is drawn. Handwritten notes also come back as pictures, labelled with their note ids.',
      inputSchema: { board },
      annotations: READ,
    },
    run(async ({ board: b }: { board: string }) => {
      const elements = await open(b, (room) => scene(room) as unknown as BoardElement[]);
      const summary = summarize(elements);
      const content: Content[] = [json({ url: boardUrl(roomIdFrom(b)), ...summary })];
      const handwritten = [...summary.columns.flatMap((c) => c.notes), ...summary.notes].filter(
        (n) => n.handwritingStrokes > 0,
      );
      for (const note of handwritten.slice(0, MAX_NOTE_IMAGES)) {
        const sticky = elements.find((e) => e.id === note.id)!;
        const parts = stickyParts(sticky, elements);
        // The note and its ink, which may run past its edge.
        const png = await toPng(parts, bounds(parts.filter((p) => p.type !== 'text'))!, 600);
        if (!png) continue;
        content.push({ type: 'text', text: `Handwriting on note ${note.id}:` });
        content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
      }
      if (handwritten.length > MAX_NOTE_IMAGES) {
        content.push({
          type: 'text',
          text: `${handwritten.length - MAX_NOTE_IMAGES} more handwritten notes: view_board with their note ids.`,
        });
      }
      if (summary.looseStrokes > 0) {
        content.push({
          type: 'text',
          text: `${summary.looseStrokes} pen strokes are on the canvas outside notes (writing or sketches): view_board shows them.`,
        });
      }
      return content;
    }),
  );

  server.registerTool(
    'view_board',
    {
      description:
        'A picture of the board, one column, or one note, to read handwriting and sketches. Typed text is not drawn in it (read_board has it).',
      inputSchema: {
        board,
        note: z.string().max(64).optional().describe('A note id from read_board: just that note, close up'),
        column: z.string().max(200).optional().describe('A column name: just that column'),
      },
      annotations: READ,
    },
    run(async ({ board: b, note, column }: { board: string; note?: string; column?: string }) => {
      const elements = await open(b, (room) => scene(room));
      const live = (elements as unknown as BoardElement[]).filter((e) => !e.isDeleted);
      let area = bounds(live);
      let shown = live;
      if (note) {
        const sticky = Board.findNote(elements, note);
        shown = stickyParts(sticky, live);
        area = bounds(shown.filter((p) => p.type !== 'text'));
      } else if (column) {
        const frame = Board.findColumn(elements, column);
        shown = live.filter((e) => e.id === frame.id || e.frameId === frame.id);
        area = bounds([frame]);
      }
      const png = area ? await toPng(shown, area, note ? 600 : 1600) : null;
      if (!png) return [json({ empty: true })];
      return [{ type: 'image', data: png.toString('base64'), mimeType: 'image/png' }];
    }),
  );

  server.registerTool(
    'create_board',
    {
      description: 'Start a new board, optionally with a title and Kanban columns. Returns its URL for the owner to open.',
      inputSchema: {
        title: z.string().max(120).optional(),
        columns: z.array(z.string().min(1).max(60)).max(12).optional().describe('e.g. ["To do", "Doing", "Done"]'),
      },
      annotations: WRITE,
    },
    run(async ({ title, columns }: { title?: string; columns?: string[] }) => {
      const id = await rooms.create(caller.sub);
      await rooms.use(id, (room) => {
        if (title) room.apply(Board.addTitle(scene(room), title) as unknown as SyncedElement[]);
        if (columns?.length) room.apply(Board.addColumns(scene(room), columns) as unknown as SyncedElement[]);
      });
      return [json({ id, url: boardUrl(id) })];
    }),
  );

  server.registerTool(
    'add_notes',
    {
      description: 'Add sticky notes, each to the end of a column or (without a column) onto the canvas. Returns their ids.',
      inputSchema: {
        board,
        notes: z
          .array(
            z.object({
              text: z.string().max(2000),
              column: z.string().max(200).optional().describe('Column name, as read_board gives it'),
              color: colorEnum.optional().describe('Default yellow'),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: WRITE,
    },
    run(async ({ board: b, notes }: { board: string; notes: { text: string; column?: string; color?: StickyColor }[] }) => {
      const ids: string[] = [];
      await edit(b, (elements) => {
        // One at a time, so each note is placed below the one before.
        const all: BoardElement[] = [];
        let current = elements;
        for (const note of notes) {
          const { created, changed } = Board.addNote(current, note);
          ids.push(created.id);
          all.push(...changed);
          const byId = new Map(current.map((e) => [e.id, e]));
          for (const c of changed) byId.set(c.id, c as unknown as SyncedElement);
          current = [...byId.values()];
        }
        // The last edit of each element wins (columns may grow twice).
        return [...new Map(all.map((e) => [e.id, e])).values()];
      });
      return [json({ added: ids })];
    }),
  );

  server.registerTool(
    'update_note',
    {
      description: "Change a note's typed text or color. Handwriting on it stays. Empty text removes the typed text.",
      inputSchema: {
        board,
        note: z.string().max(64).describe('Note id from read_board'),
        text: z.string().max(2000).optional(),
        color: colorEnum.optional(),
      },
      annotations: WRITE,
    },
    run(async ({ board: b, note, text, color }: { board: string; note: string; text?: string; color?: StickyColor }) => {
      const changed = await edit(b, (elements) => Board.updateNote(elements, note, { text, color }));
      return [json({ updated: note, changedElements: changed.length })];
    }),
  );

  server.registerTool(
    'move_note',
    {
      description: 'Move a note, with its handwriting, to the end of another column, or out of the columns onto the canvas.',
      inputSchema: {
        board,
        note: z.string().max(64).describe('Note id from read_board'),
        column: z.string().max(200).nullable().describe('Column name, or null for the canvas outside columns'),
      },
      annotations: WRITE,
    },
    run(async ({ board: b, note, column }: { board: string; note: string; column: string | null }) => {
      await edit(b, (elements) => Board.moveNote(elements, note, column));
      return [json({ moved: note, to: column })];
    }),
  );

  server.registerTool(
    'delete_note',
    {
      description: 'Delete a note with its text and handwriting. The owner can undo it on their screen.',
      inputSchema: { board, note: z.string().max(64).describe('Note id from read_board') },
      annotations: { ...WRITE, destructiveHint: true },
    },
    run(async ({ board: b, note }: { board: string; note: string }) => {
      await edit(b, (elements) => Board.deleteNote(elements, note));
      return [json({ deleted: note })];
    }),
  );

  server.registerTool(
    'add_columns',
    {
      description: 'Add Kanban columns to the right of the existing ones.',
      inputSchema: { board, names: z.array(z.string().min(1).max(60)).min(1).max(12) },
      annotations: WRITE,
    },
    run(async ({ board: b, names }: { board: string; names: string[] }) => {
      const added = await edit(b, (elements) => Board.addColumns(elements, names));
      return [json({ added: added.map((f) => ({ id: f.id, name: f.name })) })];
    }),
  );

  server.registerTool(
    'rename_column',
    {
      description: 'Rename a column.',
      inputSchema: { board, column: z.string().max(200), name: z.string().min(1).max(60) },
      annotations: WRITE,
    },
    run(async ({ board: b, column, name }: { board: string; column: string; name: string }) => {
      await edit(b, (elements) => Board.renameColumn(elements, column, name));
      return [json({ renamed: column, to: name })];
    }),
  );

  return server;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
      } else parts.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || 'null'));
      } catch {
        reject(Object.assign(new Error('bad json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function isMcpPath(path: string): boolean {
  return path === MCP_PATH || path === METADATA_PATH || path === '/.well-known/oauth-protected-resource';
}

// The HTTP side: RFC 9728 metadata, the bearer check, then one stateless MCP
// exchange per POST.
export function mcpHandler(settings: McpSettings, access: AccessCheck, rooms: Rooms) {
  const metadata = {
    resource: settings.resource,
    authorization_servers: [settings.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['openid', 'profile', 'email', 'groups'],
    resource_name: 'Design Canvas',
  };
  const challenge = (invalid: boolean) =>
    `Bearer resource_metadata="${settings.metadataUrl}"${invalid ? ', error="invalid_token"' : ''}`;

  return async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (path !== MCP_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' }, { allow: 'GET' });
      return send(res, 200, metadata);
    }
    let caller: Caller;
    try {
      caller = await access.verify(req.headers.authorization);
    } catch (error) {
      if (!(error instanceof AuthError)) console.error('MCP auth error', error);
      return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': challenge(Boolean(req.headers.authorization)) });
    }
    if (req.method !== 'POST') {
      return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { allow: 'POST' });
    }
    try {
      const body = await readJson(req);
      const server = buildServer({ rooms, caller, appUrl: settings.appUrl });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (!status) console.error('MCP request failed', error);
      if (!res.headersSent) send(res, status ?? 500, { error: status ? (error as Error).message : 'internal error' });
    }
  };
}
