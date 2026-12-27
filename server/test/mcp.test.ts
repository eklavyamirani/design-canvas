import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { WebSocket } from 'ws';
import { LIMITS, type ServerMessage } from '../../shared/protocol.ts';

// Claude's connector end to end: a stand-in Pocket ID (discovery, JWKS,
// userinfo), the real collab server, the SDK's own MCP client, and an editor
// on the room's WebSocket that must see Claude's edits live.

const PORT = 19_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'https://canvas.test';
const APP_URL = 'https://canvas.test';
const RESOURCE = `${APP_URL}/mcp`;
const USERS: Record<string, string[]> = { 'sub-ana': ['platform-admins'], 'sub-ben': ['platform-users'] };

let idp: Server;
let issuer: string;
let keys: { privateKey: CryptoKey };
let server: ChildProcess;

function token(opts: { sub?: string; aud?: string; iss?: string } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? issuer)
    .setSubject(opts.sub ?? 'sub-ana')
    .setAudience(opts.aud ?? RESOURCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(keys.privateKey);
}

async function connect(sub = 'sub-ana'): Promise<Client> {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${await token({ sub })}` } },
  });
  await client.connect(transport);
  return client;
}

type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean };

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return (await client.callTool({ name, arguments: args })) as ToolResult;
}

function data(result: ToolResult): any {
  const first = result.content[0];
  assert.equal(first.type, 'text');
  return JSON.parse(first.text);
}

async function createRoom(sub = 'sub-ana'): Promise<string> {
  const response = await fetch(`${BASE}/collab/rooms`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'x-auth-request-user': sub, 'x-auth-request-email': 'ana@example.test' },
  });
  return ((await response.json()) as { id: string }).id;
}

// An editor in the room, collecting what the server sends.
class Editor {
  ws: WebSocket;
  messages: ServerMessage[] = [];
  private wake: (() => void) | null = null;
  constructor(roomId: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab/rooms/${roomId}/ws`, {
      headers: { origin: ORIGIN, 'x-auth-request-user': 'sub-ana', 'x-auth-request-email': 'ana@example.test' },
    });
    this.ws.on('message', (raw) => {
      this.messages.push(JSON.parse(raw.toString()));
      this.wake?.();
    });
  }
  async next(type: ServerMessage['type']): Promise<ServerMessage> {
    for (;;) {
      const i = this.messages.findIndex((m) => m.type === type);
      if (i >= 0) return this.messages.splice(i, 1)[0];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no ${type}`)), 3000);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }
}

describe("Claude's connector", () => {
  before(async () => {
    const pair = await generateKeyPair('RS256');
    keys = pair;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    idp = createServer((req, res) => {
      const json = (v: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.url === '/.well-known/openid-configuration') {
        return json({ issuer, jwks_uri: `${issuer}/jwks`, userinfo_endpoint: `${issuer}/userinfo` });
      }
      if (req.url === '/jwks') return json({ keys: [jwk] });
      if (req.url === '/userinfo') {
        const payload = (req.headers.authorization ?? '').split('.')[1] ?? '';
        const sub = JSON.parse(Buffer.from(payload, 'base64url').toString() || '{}').sub;
        return json({ sub, groups: USERS[sub] ?? [] });
      }
      res.writeHead(404).end();
    });
    idp.listen(0, '127.0.0.1');
    await once(idp, 'listening');
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

    server = spawn(process.execPath, ['src/index.ts'], {
      cwd: new URL('..', import.meta.url),
      env: {
        ...process.env,
        PORT: String(PORT),
        ALLOWED_ORIGIN: ORIGIN,
        DATABASE_URL: '',
        APP_URL,
        OIDC_ISSUER: issuer,
        MCP_ALLOWED_GROUPS: 'platform-admins',
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    // Keep reading after "listening", so the server can still log on shutdown.
    await new Promise<void>((resolve) => {
      server.stdout!.on('data', (chunk) => {
        if (String(chunk).includes('listening')) resolve();
      });
    });
  });

  after(async () => {
    server.kill('SIGTERM');
    await once(server, 'exit');
    idp.close();
  });

  it('publishes its resource metadata and asks for a token', async () => {
    const meta = (await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json()) as { resource: string; authorization_servers: string[] };
    assert.deepEqual(meta.resource, RESOURCE);
    assert.deepEqual(meta.authorization_servers, [issuer]);
    const refused = await fetch(`${BASE}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/canvas\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  });

  it("refuses another app's token, another issuer, and people outside the group", async () => {
    const tokens = [await token({ aud: 'https://other.test/mcp' }), await token({ iss: 'https://elsewhere.test' }), await token({ sub: 'sub-ben' })];
    for (const t of tokens) {
      const response = await fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(response.status, 401);
    }
  });

  it('ignores the platform identity headers: a bearer token is the only way in', async () => {
    const response = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'x-auth-request-user': 'sub-ana', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(response.status, 401);
  });

  it('edits a board that an editor has open, live', async () => {
    const roomId = await createRoom();
    const editor = new Editor(roomId);
    await editor.next('init');
    const claude = await connect();

    const columns = data(await call(claude, 'add_columns', { board: `${APP_URL}/r/${roomId}`, names: ['To do', 'Done'] }));
    assert.equal(columns.added.length, 2);
    const update = (await editor.next('update')) as Extract<ServerMessage, { type: 'update' }>;
    assert.deepEqual(update.elements.map((e) => e.type), ['frame', 'frame']);

    const added = data(await call(claude, 'add_notes', { board: roomId, notes: [{ text: 'Buy milk', column: 'To do' }, { text: 'Call mum', column: 'To do', color: 'pink' }] }));
    assert.equal(added.added.length, 2);
    await editor.next('update');

    await call(claude, 'move_note', { board: roomId, note: added.added[0], column: 'Done' });
    await editor.next('update');

    const board = data(await call(claude, 'read_board', { board: roomId }));
    assert.deepEqual(
      board.columns.map((c: { name: string; notes: { text: string }[] }) => [c.name, c.notes.map((n) => n.text)]),
      [['To do', ['Call mum']], ['Done', ['Buy milk']]],
    );

    editor.ws.close();
    const listed = data(await call(claude, 'list_boards'));
    assert.ok(listed.boards.some((b: { id: string; columns: string[] }) => b.id === roomId && b.columns.includes('Done (1)')));

    const missing = await call(claude, 'move_note', { board: roomId, note: 'nope', column: 'Done' });
    assert.equal(missing.isError, true);
    await claude.close();
  });

  it('shows handwriting on a note as a picture', async () => {
    const roomId = await createRoom();
    const claude = await connect();
    const { added } = data(await call(claude, 'add_notes', { board: roomId, notes: [{ text: '' }] }));
    const board = data(await call(claude, 'read_board', { board: roomId }));
    const note = board.notes[0];
    assert.equal(note.id, added[0]);

    // An editor writes on the note with the Pencil: a stroke in its group.
    const editor = new Editor(roomId);
    const init = (await editor.next('init')) as Extract<ServerMessage, { type: 'init' }>;
    const rect = init.elements.find((e) => e.id === note.id)! as unknown as { x: number; y: number; groupIds: string[] };
    editor.ws.send(
      JSON.stringify({
        type: 'update',
        elements: [{ id: 'ink1', type: 'freedraw', version: 2, versionNonce: 5, isDeleted: false, x: rect.x + 30, y: rect.y + 30, width: 80, height: 40, points: [[0, 0], [40, 40], [80, 0]], pressures: [], simulatePressure: true, strokeWidth: 2, strokeColor: '#1e1e1e', groupIds: rect.groupIds, index: 'b0' }],
      }),
    );
    await new Promise((r) => setTimeout(r, 100));

    const result = await call(claude, 'read_board', { board: roomId });
    assert.equal(data(result).notes[0].handwritingStrokes, 1);
    const image = result.content.find((c) => c.type === 'image');
    assert.ok(image && image.type === 'image' && image.mimeType === 'image/png');

    const view = await call(claude, 'view_board', { board: roomId, note: note.id });
    assert.equal(view.content[0].type, 'image');
    editor.ws.close();
    await claude.close();
  });

  it('draws a diagram that an editor sees live, reads it back, and changes it', async () => {
    const roomId = await createRoom();
    const editor = new Editor(roomId);
    await editor.next('init');
    const claude = await connect();
    const drawn = data(
      await call(claude, 'draw_diagram', {
        board: roomId,
        nodes: [{ key: 'web', text: 'Web', shape: 'ellipse' }, { key: 'db', text: 'Postgres', color: 'blue', group: 'Private' }],
        edges: [{ from: 'web', to: 'db', text: 'SQL', color: 'blue' }],
      }),
    );
    assert.deepEqual(drawn.warnings, []);
    const update = (await editor.next('update')) as Extract<ServerMessage, { type: 'update' }>;
    assert.deepEqual(update.elements.map((e) => e.type).sort(), ['arrow', 'ellipse', 'frame', 'rectangle', 'text', 'text', 'text']);

    await call(claude, 'update_diagram', { board: roomId, changes: [{ id: drawn.nodes.db, text: 'Postgres 18' }] });
    const board = data(await call(claude, 'read_board', { board: roomId }));
    assert.deepEqual(board.shapes.map((s: { text: string }) => s.text).sort(), ['Postgres 18', 'Web']);
    assert.partialDeepStrictEqual(board.connectors, [{ from: drawn.nodes.web, to: drawn.nodes.db, text: 'SQL', color: 'blue' }]);
    assert.equal((await call(claude, 'view_board', { board: roomId, column: 'Private' })).content[0].type, 'image');

    const wrong = await call(claude, 'draw_diagram', { board: roomId, edges: [{ from: drawn.nodes.web, to: 'nope' }] });
    assert.equal(wrong.isError, true);
    await call(claude, 'delete_from_diagram', { board: roomId, ids: [drawn.nodes.web] });
    assert.deepEqual(data(await call(claude, 'read_board', { board: roomId })).connectors, []);
    editor.ws.close();
    await claude.close();
  });

  it('stores a diagram whole or not at all when the board is nearly full', async () => {
    const roomId = await createRoom();
    const filler = new Editor(roomId);
    await filler.next('init');
    const editor = new Editor(roomId);
    await editor.next('init');
    // Three places left. Deleted elements take up places too.
    const elements = Array.from({ length: LIMITS.elementsPerRoom - 3 }, (_, i) => ({ id: `f${i}`, type: 'freedraw', version: 1, versionNonce: 1, isDeleted: i > 0, x: 0, y: 0, width: 1, height: 1 }));
    filler.ws.send(JSON.stringify({ type: 'update', elements }));
    await editor.next('update');

    const claude = await connect();
    const nodes = [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }];
    const refused = await call(claude, 'draw_diagram', { board: roomId, nodes, edges: [{ from: 'a', to: 'b' }] });
    assert.equal(refused.isError, true);
    assert.match(data(refused).error, /board is full/);
    assert.deepEqual(data(await call(claude, 'read_board', { board: roomId })).shapes, []);

    // What fits still goes in, and is the first the editor hears of.
    const drawn = data(await call(claude, 'draw_diagram', { board: roomId, nodes: [{ key: 'c', text: 'C' }] }));
    const update = (await editor.next('update')) as Extract<ServerMessage, { type: 'update' }>;
    assert.deepEqual(update.elements.map((e) => e.type), ['rectangle', 'text']);
    // So do changes to what is there, on a full board.
    await call(claude, 'draw_diagram', { board: roomId, nodes: [{ key: 'd' }] });
    assert.equal((await call(claude, 'draw_diagram', { board: roomId, nodes: [{ key: 'e' }] })).isError, true);
    assert.ok(!(await call(claude, 'update_diagram', { board: roomId, changes: [{ id: drawn.nodes.c, x: 900, y: 900 }] })).isError);
    assert.ok(!(await call(claude, 'delete_from_diagram', { board: roomId, ids: [drawn.nodes.c] })).isError);
    filler.ws.close();
    editor.ws.close();
    await claude.close();
  });

  it('refuses options that do not exist, and names them', async () => {
    const roomId = await createRoom();
    const claude = await connect();
    const { nodes } = data(await call(claude, 'draw_diagram', { board: roomId, nodes: [{ key: 'a', text: 'A' }] }));
    const before = data(await call(claude, 'read_board', { board: roomId }));
    const wrong: [string, Record<string, unknown>, string][] = [
      ['draw_diagram', { nodes: [{ key: 'b', fontSize: 40 }] }, 'fontSize'],
      ['draw_diagram', { nodes: [{ key: 'b' }], edges: [{ from: 'a', to: 'b', colour: 'blue' }] }, 'colour'],
      ['draw_diagram', { nodes: [{ key: 'b' }], edges: [{ from: 'a', to: 'b', color: '#12345' }] }, '#rrggbb'],
      ['update_diagram', { changes: [{ id: nodes.a, text: 'B', rotation: 90 }] }, 'rotation'],
      ['add_elements', { elements: [{ type: 'text', x: 0, y: 0, text: 'x', link: 'https://example.com' }] }, 'link'],
      ['add_elements', { elements: [{ type: 'embeddable', x: 0, y: 0, width: 9, height: 9 }] }, 'type'],
      ['add_notes', { notes: [{ text: 'x', size: 2 }] }, 'size'],
    ];
    for (const [tool, args, key] of wrong) {
      const result = await call(claude, tool, { board: roomId, ...args });
      assert.equal(result.isError, true, `${tool} ${key}`);
      assert.ok(result.content[0].type === 'text' && result.content[0].text.includes(key), key);
    }
    assert.deepEqual(data(await call(claude, 'read_board', { board: roomId })), before);

    // Arguments of the tools themselves, all of them.
    const { tools } = await claude.listTools();
    assert.equal(tools.length, 15);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    }
    const result = await call(claude, 'list_boards', { limit: 5 });
    assert.ok(result.isError && result.content[0].type === 'text' && result.content[0].text.includes('"limit"'));
    await claude.close();
  });

  it('imports an Excalidraw file, whole or not at all', async () => {
    const roomId = await createRoom();
    const editor = new Editor(roomId);
    await editor.next('init');
    const claude = await connect();
    const content = await readFile(new URL('fixtures/macropad-wiring.excalidraw', import.meta.url), 'utf8');
    const bad = await call(claude, 'import_excalidraw', { board: roomId, content: content.slice(0, -100) });
    assert.ok(bad.isError && data(bad).error.includes('not valid JSON'));
    const result = data(await call(claude, 'import_excalidraw', { board: roomId, content }));
    assert.deepEqual(result.added, { text: 26, rectangle: 21, arrow: 13, ellipse: 130, line: 4 });
    const update = (await editor.next('update')) as Extract<ServerMessage, { type: 'update' }>;
    assert.equal(update.elements.length, 194);
    editor.ws.close();
    await claude.close();
  });

  it('starts a board with a title and columns', async () => {
    const claude = await connect();
    const made = data(await call(claude, 'create_board', { title: 'Groceries', columns: ['Need', 'Got'] }));
    assert.match(made.url, /^https:\/\/canvas\.test\/r\/[A-Za-z0-9_-]{22}$/);
    const board = data(await call(claude, 'read_board', { board: made.url }));
    assert.deepEqual(board.columns.map((c: { name: string }) => c.name), ['Need', 'Got']);
    assert.deepEqual(board.texts.map((t: { text: string }) => t.text), ['Groceries']);
    assert.ok(data(await call(claude, 'list_boards')).boards.some((b: { id: string; title: string }) => b.id === made.id && b.title === 'Groceries'));
    await claude.close();
  });
});
