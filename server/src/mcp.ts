import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  bounds,
  LINE_COLORS,
  STICKY_COLORS,
  stickyParts,
  summarize,
  type BoardElement,
  type LineColor,
  type StickyColor,
} from '../../shared/board.ts';
import { LIMITS, ROOM_ID, type SyncedElement } from '../../shared/protocol.ts';
import { AccessCheck, AuthError, MCP_PATH, METADATA_PATH, type Caller, type McpSettings } from './auth.ts';
import * as Board from './board.ts';
import * as Diagram from './diagram.ts';
import { addElements, type ElementInput, type Place } from './drawing.ts';
import { importExcalidraw } from './import.ts';
import { toPng } from './render.ts';
import type { Room, Rooms } from './rooms.ts';

// Claude's connector: Streamable HTTP, stateless, at APP_URL/mcp. Claude signs
// in through the platform's Pocket ID (auth.ts). Edits go through the open
// room like an editor's (Room.apply), so everyone in the room sees them live.

const MAX_BODY = 1024 * 1024;
// Pictures of handwritten notes sent with read_board, at most.
const MAX_NOTE_IMAGES = 8;

const INSTRUCTIONS = `The owner's boards on Design Canvas: an Excalidraw whiteboard with diagrams (shapes joined by connectors), sticky notes, Kanban columns (frames) and handwriting from an Apple Pencil. Each board is a shared room at a URL like ${'<app>/r/<id>'}; pass that URL or the id as "board".
Start with list_boards, or the board URL the owner gives you, then read_board: it lists shapes and the connectors between them, columns with their notes in order, notes outside columns, and other text. Notes written by hand come back as pictures as well: read the handwriting from them, and call view_board to see the whole canvas or one note close up.
To draw a flowchart, architecture, state machine, mind map or any other diagram, use draw_diagram with all its nodes and edges in one call (after create_board for a new board). Leave out positions and it is laid out for you; or give every node a position, for a wiring diagram say, and run edges around things with via. Then read the warnings, check it with view_board, and fix it with update_diagram and delete_from_diagram. For what is not a graph, such as a floor plan or a close-up of a part, use add_elements, which puts every element exactly where you say. An Excalidraw file goes on a board with import_excalidraw. Use notes for lists and Kanban, not for diagrams.
Changes appear live on every screen showing the board. Keep notes and labels short. Ids come from read_board.`;

const colorEnum = z.enum(Object.keys(STICKY_COLORS) as [StickyColor, ...StickyColor[]]);
const hex = z.templateLiteral(['#', z.string().regex(/[0-9a-fA-F]{6}/)]);
const strokeNames = Object.keys(LINE_COLORS) as LineColor[];
const fillEnum = z.union([z.enum(['none', ...(Object.keys(STICKY_COLORS) as StickyColor[])]), hex], { error: 'Use none, a color name or #rrggbb' });
const strokeEnum = z.union([z.enum(strokeNames), hex], { error: `Use ${strokeNames.join(', ')} or #rrggbb` });
const styleEnum = z.enum(['solid', 'dashed', 'dotted']);
const arrowEnum = z.enum(['end', 'start', 'both', 'none']);
const coordinate = z.number().min(-1_000_000).max(1_000_000);
const point = z.strictObject({ x: coordinate, y: coordinate });
const placeEnum = z.enum(['absolute', 'below', 'right']);
const lineStyle = {
  stroke: strokeEnum.optional().describe('Line color, or the color of text. Default black'),
  fill: fillEnum.optional().describe('Default none'),
  strokeWidth: z.number().min(0.5).max(50).optional().describe('Default 2'),
  strokeStyle: styleEnum.optional().describe('Default solid'),
  opacity: z.number().min(0).max(100).optional().describe('Default 100'),
  rounded: z.boolean().optional().describe('Round corners, or a curve through the points. Default false'),
};
const size = z.number().min(1).max(100_000);
const side = z.number().min(20).max(5_000);

function roomIdFrom(board: string): string {
  const trimmed = board.trim();
  const id = /\/r\/([A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(trimmed)?.[1] ?? trimmed;
  if (!ROOM_ID.test(id)) throw new Board.BoardError(`"${board}" is not a board URL or id. Use list_boards.`);
  return id;
}

type Content =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const json = (value: unknown): Content => ({ type: 'text', text: JSON.stringify(value) });

function scene(room: Room): SyncedElement[] {
  return [...room.elements.values()];
}

// Stores a tool's edit whole, or refuses it whole.
function applyAll(room: Room, changed: BoardElement[]): void {
  const elements = changed as unknown as SyncedElement[];
  const refusal = room.refusal(elements);
  if (refusal === 'full') {
    throw new Board.BoardError(
      `The board is full: it holds ${LIMITS.elementsPerRoom} elements at most, deleted ones included. Nothing was changed; start another board with create_board.`,
    );
  }
  if (refusal === 'too-large') throw new Board.BoardError('An element is too large to store. Nothing was changed.');
  room.apply(elements);
}

export function buildServer({ rooms, caller, appUrl }: { rooms: Rooms; caller: Caller; appUrl: string }): McpServer {
  const server = new McpServer({ name: 'design-canvas', version: '1.1.0' }, { instructions: INSTRUCTIONS });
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
      const elements = scene(room);
      const changed = Diagram.withConnectors(elements, change(elements));
      applyAll(room, changed);
      return { changed, elements: scene(room) };
    });

  const READ = { readOnlyHint: true, idempotentHint: true, openWorldHint: false };
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  // Every input is strict: an option that doesn't exist is an error that names
  // it, not a success that did nothing.
  const board = z.string().min(1).max(300).describe('The board: its URL (…/r/<id>) or id');

  server.registerTool(
    'list_boards',
    {
      description: 'Boards the owner started, most recently edited first, with their columns and how many notes each has.',
      inputSchema: z.strictObject({}),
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
        'Everything on a board: the shapes of its diagrams (with positions) and the connectors between them (from and to are ids), its columns with their notes top to bottom, notes outside columns, other text, lines, drawings (elements grouped to move as one; the pieces of a large one are only counted), and how much else is drawn. Handwritten notes also come back as pictures, labelled with their note ids.',
      inputSchema: z.strictObject({ board }),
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
        'A picture of the board, one column or group, or one note: to see how a diagram looks, and to read handwriting and sketches. Typed text in scripts other than Latin and Cyrillic is missing from it (read_board has it).',
      inputSchema: z.strictObject({
        board,
        note: z.string().max(64).optional().describe('A note id from read_board: just that note, close up'),
        column: z.string().max(200).optional().describe('A column or group name: just that'),
      }),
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
      description: 'Start a new board, optionally with a title and Kanban columns. Returns its URL for the owner to open. For a diagram, leave out the columns and call draw_diagram next.',
      inputSchema: z.strictObject({
        title: z.string().max(120).optional(),
        columns: z.array(z.string().min(1).max(60)).max(12).optional().describe('e.g. ["To do", "Doing", "Done"]'),
      }),
      annotations: WRITE,
    },
    run(async ({ title, columns }: { title?: string; columns?: string[] }) => {
      const id = await rooms.create(caller.sub);
      await rooms.use(id, (room) => {
        const heading = title ? Board.addTitle(scene(room), title) : [];
        const frames = columns?.length ? Board.addColumns([...scene(room), ...(heading as unknown as SyncedElement[])], columns) : [];
        applyAll(room, [...heading, ...frames]);
      });
      return [json({ id, url: boardUrl(id) })];
    }),
  );

  server.registerTool(
    'draw_diagram',
    {
      description:
        'Draw a diagram, or add to one: shapes (nodes) and the connectors between them (edges). Nodes without x and y are laid out in layers along the edges, below what is on the board; so give a new diagram in one call, without positions. Shapes grow to fit their text. Returns the id of each node, group and connector, and warnings that name connectors running through a shape they do not join: fix those with via or by moving shapes (update_diagram).',
      inputSchema: z.strictObject({
        board,
        nodes: z
          .array(
            z.strictObject({
              key: z.string().min(1).max(64).describe('Your name for the node, for edges in this call'),
              text: z.string().max(1000).optional(),
              shape: z.enum(['rectangle', 'ellipse', 'diamond', 'text']).optional().describe('Default rectangle. Diamond for decisions; text for words without a shape'),
              color: fillEnum.optional().describe('Fill. Default none'),
              group: z.string().min(1).max(60).optional().describe('Nodes with the same group are drawn inside a new frame with this name'),
              x: coordinate.optional().describe('Left edge, with y, to place it yourself (y grows downwards)'),
              y: coordinate.optional().describe('Top edge'),
              width: side.optional(),
              height: side.optional(),
            }),
          )
          .max(200)
          .optional(),
        edges: z
          .array(
            z.strictObject({
              from: z.string().min(1).max(64).describe('Key of a node in this call, or id of a shape, note or text on the board'),
              to: z.string().min(1).max(64).describe('As from'),
              text: z.string().max(200).optional().describe('Label'),
              color: strokeEnum.optional().describe('Default black'),
              style: styleEnum.optional().describe('Default solid'),
              arrow: arrowEnum.optional().describe('Which ends have an arrowhead. Default end'),
              via: z.array(point).max(50).optional().describe('Waypoints on the board, in order, to run it around things. Both nodes need a position. A waypoint level with a node meets it straight on'),
            }),
          )
          .max(400)
          .optional(),
        direction: z.enum(['down', 'right']).optional().describe('Which way the layout flows. Default down'),
      }),
      annotations: WRITE,
    },
    run(
      async ({ board: b, nodes, edges, direction }: { board: string; nodes?: Diagram.NodeInput[]; edges?: Diagram.EdgeInput[]; direction?: 'down' | 'right' }) => {
        let drawn: ReturnType<typeof Diagram.drawDiagram> | undefined;
        const { changed, elements } = await edit(
          b,
          (before) => (drawn = Diagram.drawDiagram(before, { nodes: nodes ?? [], edges: edges ?? [], direction })).changed,
        );
        const { nodes: ids, groups, connectors } = drawn!;
        return [json({ nodes: ids, groups, connectors, warnings: Diagram.crossings(elements, changed) })];
      },
    ),
  );

  server.registerTool(
    'add_elements',
    {
      description:
        'Draw freely, for what is not a graph: a floor plan, a breadboard, an illustration, an annotation. Every element goes exactly where you put it, later ones on top. For shapes joined by connectors use draw_diagram: arrows drawn here are attached to nothing. Returns the ids in order (with group, only the id of the drawing) and where it went.',
      inputSchema: z.strictObject({
        board,
        elements: z
          .array(
            z.discriminatedUnion('type', [
              z.strictObject({
                type: z.enum(['rectangle', 'ellipse', 'diamond']),
                x: coordinate.describe('Left edge'),
                y: coordinate.describe('Top edge (y grows downwards)'),
                width: size,
                height: size,
                text: z.string().max(1000).optional().describe('Label, centered, in size 20'),
                ...lineStyle,
              }),
              z.strictObject({
                type: z.literal('text'),
                x: coordinate.describe('Left edge, center or right edge, as align says'),
                y: coordinate.describe('Top edge'),
                text: z.string().min(1).max(5000).refine((t) => t.trim() !== '', 'Text must not be blank'),
                fontSize: z.number().min(4).max(400).optional().describe('Default 20'),
                align: z.enum(['left', 'center', 'right']).optional().describe('Default left'),
                ...lineStyle,
              }),
              z.strictObject({
                type: z.enum(['line', 'arrow']),
                points: z.array(point).min(2).max(1000).describe('On the same coordinates as x and y. A line that ends where it starts is filled'),
                ...lineStyle,
              }),
            ]),
          )
          .min(1)
          .max(500),
        group: z.boolean().optional().describe('Make it one drawing, which drags and deletes as one. Default false'),
        place: placeEnum.optional().describe('Default below: moved, as a whole, clear of what is on the board. absolute: exactly at the coordinates given'),
      }),
      annotations: WRITE,
    },
    run(async ({ board: b, elements, group, place }: { board: string; elements: ElementInput[]; group?: boolean; place?: Place }) => {
      let added: ReturnType<typeof addElements> | undefined;
      await edit(b, (before) => (added = addElements(before, elements, { group, place })).changed);
      const { ids, drawing, bounds: at, warnings } = added!;
      return [json({ ...(drawing ? { drawing } : { ids }), bounds: at, warnings })];
    }),
  );

  server.registerTool(
    'import_excalidraw',
    {
      description:
        'Add the drawing in an .excalidraw file, or copied from Excalidraw, to a board. What is on the board stays as it is. Images and embeds are left out. Returns how many elements of each type it added, where, and warnings.',
      inputSchema: z.strictObject({
        board,
        content: z.string().min(1).describe('The whole text of the file (JSON), up to about 1 MB'),
        place: placeEnum.optional().describe('Default below: moved, as a whole, clear of what is on the board. absolute: at the coordinates in the file'),
      }),
      annotations: WRITE,
    },
    run(async ({ board: b, content, place }: { board: string; content: string; place?: Place }) => {
      let imported: ReturnType<typeof importExcalidraw> | undefined;
      await edit(b, (before) => (imported = importExcalidraw(before, content, place)).changed);
      const { counts, bounds: at, warnings } = imported!;
      return [json({ added: counts, bounds: at, warnings })];
    }),
  );

  server.registerTool(
    'update_diagram',
    {
      description:
        'Change shapes, text, lines and connectors: text, color, shape, position, size, line style, arrowheads, waypoints. Connectors follow the shapes and notes they join, and keep their waypoints. To join different shapes, delete the connector and draw another. Empty text removes a label. Returns warnings as draw_diagram does.',
      inputSchema: z.strictObject({
        board,
        changes: z
          .array(
            z.strictObject({
              id: z.string().min(1).max(64).describe('Id of a shape, text or connector, from read_board or draw_diagram'),
              text: z.string().max(1000).optional(),
              shape: z.enum(['rectangle', 'ellipse', 'diamond']).optional().describe('Shapes only'),
              color: z.union([fillEnum, strokeEnum], { error: 'Use a color name or #rrggbb' }).optional().describe('Fill of a shape, or line color of a connector or line (which can also be red or black, but not none)'),
              x: coordinate.optional().describe('Left edge; shapes and text'),
              y: coordinate.optional().describe('Top edge; shapes and text'),
              width: side.optional().describe('Shapes only'),
              height: side.optional().describe('Shapes only'),
              style: styleEnum.optional().describe('Line style; shapes, lines and connectors'),
              arrow: arrowEnum.optional().describe('Which ends have an arrowhead; connectors only'),
              via: z.array(point).max(50).optional().describe('Waypoints, replacing the ones it has; empty for a straight line. Connectors only'),
            }),
          )
          .min(1)
          .max(200),
      }),
      annotations: WRITE,
    },
    run(async ({ board: b, changes }: { board: string; changes: Diagram.ChangeInput[] }) => {
      const { changed, elements } = await edit(b, (before) => Diagram.updateDiagram(before, changes));
      return [json({ updated: changes.map((c) => c.id), warnings: Diagram.crossings(elements, changed) })];
    }),
  );

  server.registerTool(
    'delete_from_diagram',
    {
      description:
        "Delete shapes, text, lines, connectors, groups or drawings. A shape's label and connectors go with it, and everything in a drawing; what is in a group stays.",
      inputSchema: z.strictObject({ board, ids: z.array(z.string().min(1).max(64)).min(1).max(200).describe('Ids from read_board or draw_diagram') }),
      annotations: { ...WRITE, destructiveHint: true },
    },
    run(async ({ board: b, ids }: { board: string; ids: string[] }) => {
      await edit(b, (elements) => Diagram.deleteFromDiagram(elements, ids));
      return [json({ deleted: ids })];
    }),
  );

  server.registerTool(
    'add_notes',
    {
      description: 'Add sticky notes, each to the end of a column or (without a column) onto the canvas. Returns their ids.',
      inputSchema: z.strictObject({
        board,
        notes: z
          .array(
            z.strictObject({
              text: z.string().max(2000),
              column: z.string().max(200).optional().describe('Column name, as read_board gives it'),
              color: colorEnum.optional().describe('Default yellow'),
            }),
          )
          .min(1)
          .max(50),
      }),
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
      inputSchema: z.strictObject({
        board,
        note: z.string().max(64).describe('Note id from read_board'),
        text: z.string().max(2000).optional(),
        color: colorEnum.optional(),
      }),
      annotations: WRITE,
    },
    run(async ({ board: b, note, text, color }: { board: string; note: string; text?: string; color?: StickyColor }) => {
      const { changed } = await edit(b, (elements) => Board.updateNote(elements, note, { text, color }));
      return [json({ updated: note, changedElements: changed.length })];
    }),
  );

  server.registerTool(
    'move_note',
    {
      description: 'Move a note, with its handwriting, to the end of another column, or out of the columns onto the canvas.',
      inputSchema: z.strictObject({
        board,
        note: z.string().max(64).describe('Note id from read_board'),
        column: z.string().max(200).nullable().describe('Column name, or null for the canvas outside columns'),
      }),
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
      description: 'Delete a note with its text, handwriting and connectors. The owner can undo it on their screen.',
      inputSchema: z.strictObject({ board, note: z.string().max(64).describe('Note id from read_board') }),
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
      inputSchema: z.strictObject({ board, names: z.array(z.string().min(1).max(60)).min(1).max(12) }),
      annotations: WRITE,
    },
    run(async ({ board: b, names }: { board: string; names: string[] }) => {
      const { changed: added } = await edit(b, (elements) => Board.addColumns(elements, names));
      return [json({ added: added.map((f) => ({ id: f.id, name: f.name })) })];
    }),
  );

  server.registerTool(
    'rename_column',
    {
      description: 'Rename a column.',
      inputSchema: z.strictObject({ board, column: z.string().max(200), name: z.string().min(1).max(60) }),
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
