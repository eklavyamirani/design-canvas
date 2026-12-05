import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Excalidraw, LiveCollaborationTrigger } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from '@excalidraw/excalidraw/types';
import type { SyncedElement } from '../../shared/protocol';
import { Collab } from '../collab/Collab';
import type { SavedScene } from '../storage';
import { Cast, MAYA, PRIYA, SAM, YOU, peerColor, type CastOptions } from './cast';
import { DemoSocket } from './peer';
import { DemoServer, fingerprint, type Conflict } from './server';
import type { DemoStore } from './db';
import DebugPane from './DebugPane';
import { capitalise, describe, person, possessive } from './names';
import './demo.css';

const INITIAL_LATENCY_MS = 150;
// The demo's one room, in the database in this browser.
export const DEMO_ROOM = 'collaboration-demo';

// store: the database the room is kept in; null if it could not be opened
// (storeError says why), and the room is then in memory only.
type Demo = { server: DemoServer; cast: Cast; store: DemoStore | null; storeError: string | null };

// The collaboration demo (?demo): a room whose server and other people are
// simulated in this page. In the Pages build the room is kept in Postgres
// running in this browser (src/demo/db.ts), with the collab server's schema;
// in the platform build, in memory. Either way nothing is sent anywhere. Started from the menu, the room starts over from a copy of the
// drawing; reloaded, it carries on where it was.
export default function DemoEditor({ seed, children }: { seed: SavedScene | null; children: ReactNode }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [demo, setDemo] = useState<Demo | null>(null);
  const [theme, setTheme] = useState<string>('light');
  const [open, setOpen] = useState(() => window.innerWidth >= 640);
  // ?demo&debug opens "Behind the scenes" straight away.
  const [debug, setDebug] = useState(() => new URLSearchParams(location.search).has('debug'));
  // The element "Behind the scenes" shows: the last one clicked there, or
  // selected on the canvas.
  const [focus, setFocus] = useState<string | null>(null);
  const selection = useRef('');
  const collab = useRef<Collab | null>(null);
  const initial = useMemo<ExcalidrawInitialDataState>(
    () =>
      seed
        ? { ...seed, appState: { ...seed.appState, name: 'Collaboration demo' }, scrollToContent: true }
        : {
            appState: {
              theme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
              name: 'Collaboration demo',
            },
          },
    [seed],
  );

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let stop = () => {};
    void (async () => {
      const server = new DemoServer({ latencyMs: INITIAL_LATENCY_MS });
      let store: DemoStore | null = null;
      let storeError: string | null = null;
      // The database in the browser is for the public (Pages) build. The
      // platform build keeps the room in memory: its CSP doesn't allow
      // WebAssembly, and testing import.meta.env itself here lets the bundler
      // leave PGlite out of that build altogether.
      if (import.meta.env.VITE_COLLAB !== 'on') {
        try {
          store = await (await import('./browserDb')).openBrowserStore();
          if (cancelled) return;
          // From the menu, with a drawing: start the room over from it.
          if (seed) await store.resetRoom(DEMO_ROOM);
          if (!(await store.roomExists(DEMO_ROOM))) await store.createRoom(DEMO_ROOM, YOU.id);
          await server.open(store, DEMO_ROOM);
        } catch (error) {
          storeError = error instanceof Error ? error.message : String(error);
          store = null;
        }
      }
      if (cancelled) return;
      const cast = new Cast(server, { mayaEdits: true, mayaContests: false });
      const session = new Collab('demo', api, () => {}, () => new DemoSocket(server, YOU) as unknown as WebSocket);
      collab.current = session;
      session.start();
      cast.start();
      setDemo({ server, cast, store, storeError });
      stop = () => {
        cast.stop();
        session.stop();
        server.stop();
        collab.current = null;
      };
    })();
    return () => {
      cancelled = true;
      stop();
      setDemo(null);
    };
    // The seed is read once, when the demo starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  // Start the room over, empty: nothing waiting to be written survives.
  const startOver = async () => {
    if (!demo?.store) return;
    demo.cast.stop();
    demo.server.stop({ save: false });
    await demo.store.resetRoom(DEMO_ROOM);
    location.replace(location.href);
  };

  return (
    <div className="demo-root" data-theme={theme}>
      <div className="demo-stage">
        <Excalidraw
          excalidrawAPI={setApi}
          initialData={initial}
          isCollaborating
          onChange={(_elements, appState, files) => {
            if (appState.theme !== theme) setTheme(appState.theme);
            const selected = Object.keys(appState.selectedElementIds);
            const key = selected.join(',');
            if (key !== selection.current) {
              selection.current = key;
              if (selected.length === 1) setFocus(selected[0]);
            }
            collab.current?.onChange(files);
          }}
          onPointerUpdate={(payload) => collab.current?.onPointerUpdate(payload)}
          renderTopRightUI={() => <LiveCollaborationTrigger isCollaborating onSelect={() => setOpen((was) => !was)} />}
        >
          {children}
        </Excalidraw>
        {demo && api && (
          <DemoPanel
            demo={demo}
            api={api}
            open={open}
            setOpen={setOpen}
            debug={debug}
            toggleDebug={() => setDebug((was) => !was)}
            startOver={startOver}
          />
        )}
      </div>
      {debug && demo && api && (
        <DebugPane
          server={demo.server}
          cast={demo.cast}
          store={demo.store}
          storeError={demo.storeError}
          api={api}
          focus={focus}
          setFocus={setFocus}
          onClose={() => setDebug(false)}
        />
      )}
    </div>
  );
}

const PEOPLE = [
  { peer: YOU, role: 'editing' },
  { peer: MAYA, role: 'editing your shapes' },
  { peer: PRIYA, role: 'viewing, following you' },
  { peer: SAM, role: 'viewing' },
];

function DemoPanel({
  demo,
  api,
  open,
  setOpen,
  debug,
  toggleDebug,
  startOver,
}: {
  demo: Demo;
  api: ExcalidrawImperativeAPI;
  open: boolean;
  setOpen: (open: boolean) => void;
  debug: boolean;
  toggleDebug: () => void;
  startOver: () => void;
}) {
  const { server, cast } = demo;
  const [, render] = useState(0);
  const [latency, setLatency] = useState(server.latencyMs);
  const [options, setOptions] = useState<CastOptions>(cast.options);

  // Copies converge a moment after each edit, so look again a few times a second.
  useEffect(() => {
    const rerender = () => render((n) => n + 1);
    const unsubscribe = server.subscribe(rerender);
    const timer = window.setInterval(rerender, 250);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [server]);

  const setOption = (change: Partial<CastOptions>) => {
    const next = { ...options, ...change };
    cast.options = next;
    setOptions(next);
  };

  const mayaOnline = cast.maya.link.online;
  const reference = fingerprint(server.elements.values());
  const copies = [
    { name: 'You', id: YOU.id, fingerprint: fingerprint(api.getSceneElementsIncludingDeleted()) },
    { name: 'Server', id: null, fingerprint: reference },
    ...cast.peers.map((peer) => ({ name: peer.peer.name, id: peer.peer.id, fingerprint: fingerprint(peer.replica.values()) })),
  ];
  const behind = copies.filter((copy) => copy.fingerprint !== reference).length;

  if (!open) {
    return (
      <button type="button" className="demo-pill" onClick={() => setOpen(true)}>
        <span className={`demo-sync-dot ${behind === 0 ? 'ok' : 'busy'}`} />
        Demo · {PEOPLE.length} people
      </button>
    );
  }

  return (
    <aside className="demo-panel" aria-label="Collaboration demo">
      <header>
        <div>
          <strong>Collaboration demo</strong>
          <p>
            {demo.store
              ? 'Simulated in this tab, kept in a database in this browser. Nothing is sent anywhere.'
              : 'Simulated in this tab. Nothing is sent or saved.'}
          </p>
          {demo.storeError && <p className="demo-warning">The browser database didn’t open ({demo.storeError}), so the room is in memory only.</p>}
        </div>
        <button type="button" className="demo-icon" aria-label="Minimise" onClick={() => setOpen(false)}>
          –
        </button>
      </header>

      <section>
        <ul className="demo-people">
          {PEOPLE.map(({ peer, role }) => (
            <li key={peer.id}>
              <span className="demo-dot" style={{ background: peerColor(peer.id) }} />
              <span className="demo-name">{peer.name}</span>
              <span className="demo-role">{peer === MAYA && !mayaOnline ? 'offline, still editing' : role}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="demo-controls">
        <label className="demo-range">
          <span>
            Network delay <output>{latency} ms</output>
          </span>
          <input
            type="range"
            min={0}
            max={1500}
            step={50}
            value={latency}
            onChange={(event) => {
              const value = Number(event.target.value);
              server.latencyMs = value;
              setLatency(value);
            }}
          />
        </label>
        <label className="demo-check">
          <input type="checkbox" checked={options.mayaEdits} onChange={(event) => setOption({ mayaEdits: event.target.checked })} />
          Maya edits
        </label>
        <label className="demo-check">
          <input
            type="checkbox"
            checked={options.mayaContests}
            disabled={!options.mayaEdits}
            onChange={(event) => setOption({ mayaContests: event.target.checked })}
          />
          Maya grabs whatever you select
        </label>
        <button type="button" onClick={() => cast.maya.link.setOnline(!mayaOnline)}>
          {mayaOnline ? "Cut Maya's connection" : 'Reconnect Maya'}
        </button>
        <button type="button" aria-pressed={debug} onClick={toggleDebug}>
          {debug ? 'Hide behind the scenes' : 'Behind the scenes: messages, server, database'}
        </button>
        {demo.store && (
          <button type="button" className="demo-subtle" onClick={startOver}>
            Start over with an empty room
          </button>
        )}
      </section>

      <section>
        <h3>Copies of the drawing</h3>
        <p className={`demo-sync ${behind === 0 ? 'ok' : 'busy'}`}>
          <span className={`demo-sync-dot ${behind === 0 ? 'ok' : 'busy'}`} />
          {behind === 0 ? `All ${copies.length} copies match` : `${behind} of ${copies.length} catching up`}
        </p>
        <ul className="demo-copies">
          {copies.map((copy) => (
            <li key={copy.name} className={copy.fingerprint === reference ? 'ok' : 'busy'}>
              {copy.id && <span className="demo-dot" style={{ background: peerColor(copy.id) }} />}
              {copy.name}
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h3>Concurrent edits</h3>
        <Conflicts server={server} api={api} />
        <details>
          <summary>How they resolve</summary>
          <p>
            Every element carries a <code>version</code>, bumped on each edit, and a random <code>versionNonce</code>.
            Each copy (yours, the server's, everyone else's) keeps an incoming edit only if its version is higher, or
            the same with a lower nonce. The rule gives the same answer whatever order edits arrive in, so every copy
            ends up identical without locking anything.
          </p>
          <p>
            It works per element: when two people change the same element at once, one whole edit is kept and the
            other is dropped, even if they changed different things.
          </p>
        </details>
      </section>
    </aside>
  );
}

function Conflicts({ server, api }: { server: DemoServer; api: ExcalidrawImperativeAPI }) {
  // A shape's label is an element of its own, so dragging a labelled shape
  // conflicts twice. Show the shape's entry only.
  const all = server.recentConflicts();
  const listed = new Set(all.map((conflict) => conflict.elementId));
  const conflicts = all
    .filter((conflict) => {
      const container = server.elements.get(conflict.elementId)?.containerId;
      return !(typeof container === 'string' && listed.has(container));
    })
    .slice(0, 6);
  if (conflicts.length === 0) {
    return (
      <p className="demo-empty">
        None yet. Drag a shape while Maya is moving it, or turn on <em>Maya grabs whatever you select</em>.
      </p>
    );
  }
  const focus = (id: string) => {
    const element = api.getSceneElements().find((candidate) => candidate.id === id);
    if (element) api.scrollToContent(element, { animate: true });
  };
  return (
    <ol className="demo-conflicts">
      {conflicts.map((conflict) => (
        <li key={conflict.key}>
          <button type="button" onClick={() => focus(conflict.elementId)}>
            <ConflictText conflict={conflict} elements={server.elements} />
          </button>
        </li>
      ))}
    </ol>
  );
}

function ConflictText({ conflict, elements }: { conflict: Conflict; elements: Map<string, SyncedElement> }) {
  const { kept, lost, keptVersion, lostVersion, reason, count } = conflict;
  return (
    <>
      <span className="demo-conflict-head">
        <span className="demo-dot" style={{ background: peerColor(kept) }} />
        <span className="demo-dot" style={{ background: peerColor(lost) }} />
        {capitalise(person(kept))} and {person(lost)} changed {describe(conflict.elementId, elements)} at once
        {count > 1 && <span className="demo-count"> ×{count}</span>}
      </span>
      <span className="demo-conflict-why">
        Kept {possessive(kept)}:{' '}
        {reason === 'version'
          ? `higher version (v${keptVersion.version} over v${lostVersion.version})`
          : `both v${keptVersion.version}, lower versionNonce breaks the tie`}
      </span>
    </>
  );
}
