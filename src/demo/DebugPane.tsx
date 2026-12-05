import { useEffect, useState, type ReactNode } from 'react';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { wins, type SyncedElement } from '../../shared/protocol';
import { MAYA, PRIYA, SAM, YOU, peerColor, type Cast } from './cast';
import { labelsOf, nameOf, personName } from './names';
import type { DemoServer, Revision, Verdict, Wire } from './server';
import type { DemoStore } from './db';
import DatabaseTab from './DatabaseTab';

// "Behind the scenes": every message that crosses the demo's simulated
// network, what the server did with each edit, and the room as the server
// holds it. Everything shown is read from the demo's own server and peers.

const PEOPLE = [YOU, MAYA, PRIYA, SAM];
const LIST_MAX = 200;

type Tab = 'messages' | 'document' | 'database';

type Props = {
  server: DemoServer;
  cast: Cast;
  store: DemoStore | null;
  storeError: string | null;
  api: ExcalidrawImperativeAPI;
  focus: string | null;
  setFocus: (id: string | null) => void;
  onClose: () => void;
};

export default function DebugPane({ server, cast, store, storeError, api, focus, setFocus, onClose }: Props) {
  const [tab, setTab] = useState<Tab>('messages');
  // Paused, the lists stop at the last message sent before the pause, and the
  // document is the one the server held then.
  const [frozen, setFrozen] = useState<{ seq: number; elements: Map<string, SyncedElement> } | null>(null);
  const [, tick] = useState(0);
  // Messages up to this one are hidden by Clear.
  const [clearedAt, setClearedAt] = useState(0);

  useEffect(() => {
    if (frozen) return;
    const timer = window.setInterval(() => tick((n) => n + 1), 250);
    return () => window.clearInterval(timer);
  }, [frozen]);

  const openElement = (id: string) => {
    setFocus(id);
    setTab('document');
  };

  return (
    <aside className="dbg" aria-label="Behind the scenes">
      <header className="dbg-head">
        <div>
          <strong>Behind the scenes</strong>
          <p>Every message on the network, and the room as the server keeps it.</p>
        </div>
        <div className="dbg-head-actions">
          {tab === 'messages' && (
            <button type="button" className="dbg-button" onClick={() => setClearedAt(server.lastSeq)}>
              Clear
            </button>
          )}
          <button
            type="button"
            className={`dbg-button ${frozen ? 'on' : ''}`}
            aria-pressed={frozen !== null}
            onClick={() => setFrozen(frozen ? null : { seq: server.lastSeq, elements: new Map(server.elements) })}
          >
            {frozen ? 'Resume' : 'Pause'}
          </button>
          <button type="button" className="demo-icon" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
      </header>
      <div className="dbg-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'messages'} onClick={() => setTab('messages')}>
          Messages
        </button>
        <button type="button" role="tab" aria-selected={tab === 'document'} onClick={() => setTab('document')}>
          Server document <span className="dbg-count">{(frozen?.elements ?? server.elements).size}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'database'} onClick={() => setTab('database')}>
          Database
        </button>
      </div>
      {frozen && (
        <p className="dbg-paused">
          Paused at message #{frozen.seq}. {server.lastSeq - frozen.seq} sent since.
        </p>
      )}
      {tab === 'database' ? (
        <DatabaseTab store={store} storeError={storeError} server={server} paused={frozen !== null} />
      ) : tab === 'messages' ? (
        <Messages server={server} frozenSeq={frozen?.seq ?? null} clearedAt={clearedAt} openElement={openElement} />
      ) : (
        <Document
          server={server}
          cast={cast}
          api={api}
          elements={frozen?.elements ?? server.elements}
          frozenSeq={frozen?.seq ?? null}
          focus={focus}
          setFocus={setFocus}
        />
      )}
    </aside>
  );
}

// ---------------------------------------------------------------- Messages

function Messages({
  server,
  frozenSeq,
  clearedAt,
  openElement,
}: {
  server: DemoServer;
  frozenSeq: number | null;
  clearedAt: number;
  openElement: (id: string) => void;
}) {
  const [pointers, setPointers] = useState(false);
  // Off: what the server relays is shown in the row of the message it relays.
  const [separate, setSeparate] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<number | null>(null);

  const toggle = (id: string) =>
    setHidden((was) => {
      const next = new Set(was);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const all = server.wireLog(pointers);
  const relays = new Map<number, Wire[]>();
  for (const wire of all) {
    if (wire.cause === undefined) continue;
    relays.set(wire.cause, [...(relays.get(wire.cause) ?? []), wire]);
  }
  const shown = all
    .filter(
      (wire) =>
        (separate || wire.cause === undefined) &&
        wire.seq > clearedAt &&
        (frozenSeq === null || wire.seq <= frozenSeq) &&
        !hidden.has(wire.peer),
    )
    .slice(-LIST_MAX)
    .reverse();
  const labels = labelsOf(server.elements.values());

  return (
    <div className="dbg-body">
      <Topology server={server} pointers={pointers} hidden={hidden} toggle={toggle} paused={frozenSeq !== null} />
      <div className="dbg-filters">
        {PEOPLE.map((peer) => (
          <button
            key={peer.id}
            type="button"
            className={`dbg-chip ${hidden.has(peer.id) ? 'off' : ''}`}
            aria-pressed={!hidden.has(peer.id)}
            onClick={() => toggle(peer.id)}
          >
            <span className="demo-dot" style={{ background: peerColor(peer.id) }} />
            {peer.name}
          </button>
        ))}
        <label className="dbg-check">
          <input type="checkbox" checked={pointers} onChange={(event) => setPointers(event.target.checked)} />
          Cursor moves
        </label>
        <label className="dbg-check">
          <input type="checkbox" checked={separate} onChange={(event) => setSeparate(event.target.checked)} />
          Relays as rows
        </label>
      </div>
      {shown.length === 0 ? (
        <p className="demo-empty dbg-pad">No messages yet. Draw something, or wait for Maya.</p>
      ) : (
        <ol className="dbg-wires">
          {shown.map((wire) => (
            <WireRow
              key={wire.seq}
              wire={wire}
              server={server}
              labels={labels}
              relays={separate ? undefined : relays.get(wire.seq)}
              open={open === wire.seq}
              toggle={() => setOpen(open === wire.seq ? null : wire.seq)}
              openElement={openElement}
            />
          ))}
        </ol>
      )}
    </div>
  );
}

function WireRow({
  wire,
  server,
  labels,
  relays,
  open,
  toggle,
  openElement,
}: {
  wire: Wire;
  server: DemoServer;
  labels: Map<string, string>;
  relays: Wire[] | undefined;
  open: boolean;
  toggle: () => void;
  openElement: (id: string) => void;
}) {
  const type = wire.message.type;
  const dropped = wire.verdicts?.filter((verdict) => !verdict.kept) ?? [];
  const concurrent = wire.verdicts?.some((verdict) => verdict.concurrent) ?? false;
  return (
    <li className={`dbg-wire ${wire.state} ${open ? 'open' : ''}`}>
      <button type="button" className="dbg-wire-head" aria-expanded={open} onClick={toggle}>
        <span className="dbg-time">{seconds(wire.sentAt - server.startedAt)}</span>
        <Route wire={wire} />
        <span className={`dbg-type t-${type}`}>{type}</span>
        <WireState wire={wire} />
        <span className="dbg-summary">
          {summary(wire, labels)}
          {wire.verdicts && (
            <span className={`dbg-verdict ${dropped.length > 0 ? 'lost' : 'kept'}`}>
              {dropped.length === 0
                ? 'kept'
                : dropped.length === wire.verdicts.length
                  ? `dropped: ${dropped[0].reason}`
                  : `${dropped.length} of ${wire.verdicts.length} dropped`}
            </span>
          )}
          {concurrent && <span className="dbg-tag">concurrent</span>}
        </span>
        {relays && relays.length > 0 && (
          <span className="dbg-fanout">
            <span className="dbg-muted">relayed to</span>
            {relays.map((relay) => (
              <span key={relay.seq} className={`dbg-fan ${relay.state}`}>
                <span className="demo-dot" style={{ background: peerColor(relay.peer) }} />
                {personName(relay.peer)} <span className="dbg-muted">{shortState(relay)}</span>
              </span>
            ))}
          </span>
        )}
      </button>
      {open && <WireDetail wire={wire} server={server} labels={labels} openElement={openElement} />}
    </li>
  );
}

function Route({ wire }: { wire: Wire }) {
  const peer = (
    <span className="dbg-peer">
      <span className="demo-dot" style={{ background: peerColor(wire.peer) }} />
      {personName(wire.peer)}
    </span>
  );
  const server = <span className="dbg-peer">Server</span>;
  return (
    <span className="dbg-route">
      {wire.dir === 'up' ? peer : server}
      <span aria-label="to">→</span>
      {wire.dir === 'up' ? server : peer}
    </span>
  );
}

function WireState({ wire }: { wire: Wire }) {
  switch (wire.state) {
    case 'in-flight':
      return <span className="dbg-state flying">in flight</span>;
    case 'held':
      return <span className="dbg-state held">waiting, offline</span>;
    case 'dropped':
      return <span className="dbg-state dropped">not sent</span>;
    case 'delivered':
      return <span className="dbg-state">{Math.max(0, (wire.arriveAt ?? wire.sentAt) - wire.sentAt)} ms</span>;
  }
}

function summary(wire: Wire, labels: Map<string, string>): string {
  const message = wire.message;
  switch (message.type) {
    case 'update': {
      const local = new Map(labels);
      for (const [id, text] of labelsOf(message.elements)) local.set(id, text);
      const names = message.elements.slice(0, 2).map((element) => `${nameOf(element, local)} v${element.version}`);
      const more = message.elements.length - names.length;
      return `${names.join(', ')}${more > 0 ? ` +${more} more` : ''}`;
    }
    case 'init':
      return `the room: ${count(message.elements.length, 'element')}, ${count(message.peers.length, 'other person', 'other people')}`;
    case 'pointer':
      return `cursor at ${Math.round(message.pointer.x)}, ${Math.round(message.pointer.y)}${message.pointer.tool === 'laser' ? ', laser' : ''}${message.button === 'down' ? ', pressed' : ''}`;
    case 'peer-joined':
      return `${message.peer.name} joined`;
    case 'peer-left':
      return `${personName(message.id)} left`;
    case 'files':
      return count(message.files.length, 'image');
    case 'file-request':
      return `asks for ${count(message.ids.length, 'image')}`;
    case 'error':
      return message.message;
  }
}

function WireDetail({
  wire,
  server,
  labels,
  openElement,
}: {
  wire: Wire;
  server: DemoServer;
  labels: Map<string, string>;
  openElement: (id: string) => void;
}) {
  const log = server.wireLog(wire.message.type === 'pointer');
  const relays = log.filter((other) => other.cause === wire.seq);
  const cause = wire.cause === undefined ? undefined : log.find((other) => other.seq === wire.cause);
  const json = JSON.stringify(wire.message);
  const elements = wire.message.type === 'update' ? wire.message.elements : [];
  const names = new Map(labels);
  for (const [id, text] of labelsOf(elements)) names.set(id, text);
  return (
    <div className="dbg-detail">
      {wire.verdicts && (
        <section>
          <h4>What the server did</h4>
          <table className="dbg-table">
            <thead>
              <tr>
                <th>Element</th>
                <th>Sent</th>
                <th>Server had</th>
                <th>Result</th>
              </tr>
            </thead>
            <tbody>
              {wire.verdicts.map((verdict) => {
                const element = elements.find((candidate) => candidate.id === verdict.id);
                return (
                  <tr key={verdict.id}>
                    <td>
                      <button type="button" className="dbg-link" onClick={() => openElement(verdict.id)}>
                        {element ? nameOf(element, names) : shortId(verdict.id)}
                      </button>
                    </td>
                    <td>
                      <VersionText version={verdict.version} nonce={verdict.versionNonce} />
                    </td>
                    <td>
                      {verdict.had ? (
                        <>
                          <VersionText version={verdict.had.version} nonce={verdict.had.versionNonce} />
                          {verdict.had.writer && <span className="dbg-muted"> by {personName(verdict.had.writer)}</span>}
                        </>
                      ) : (
                        <span className="dbg-muted">nothing</span>
                      )}
                    </td>
                    <td>
                      <VerdictText verdict={verdict} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {wire.verdicts.some((verdict) => verdict.concurrent) && (
            <p className="dbg-note">
              Concurrent: the version the server had was written by someone else, and {personName(wire.peer)} had not
              received it before editing. Neither edit knew about the other, so the rule picks one.
            </p>
          )}
        </section>
      )}
      {wire.dir === 'up' && wire.message.type !== 'pointer' && wire.state === 'delivered' && (
        <p className="dbg-note">
          {relays.length === 0
            ? wire.verdicts
              ? 'Relayed to nobody: the server keeps and passes on only edits that win.'
              : 'Not relayed.'
            : `Relayed to ${relays.map((relay) => `${personName(relay.peer)} (#${relay.seq}, ${relayState(relay)})`).join(', ')}.`}
        </p>
      )}
      {cause && (
        <p className="dbg-note">
          The server passing on #{cause.seq} from {personName(cause.peer)}
          {cause.verdicts && cause.verdicts.some((verdict) => !verdict.kept) ? ', only the elements it kept' : ''}.
        </p>
      )}
      <section>
        <h4>
          Message #{wire.seq} <span className="dbg-muted">· {bytes(json.length)} as JSON</span>
        </h4>
        <Json value={wire.message} />
      </section>
    </div>
  );
}

function shortState(wire: Wire): string {
  if (wire.state === 'delivered') return `${(wire.arriveAt ?? wire.sentAt) - wire.sentAt} ms`;
  if (wire.state === 'held') return 'waiting';
  if (wire.state === 'dropped') return 'not sent';
  return '…';
}

function relayState(wire: Wire): string {
  if (wire.state === 'delivered') return `arrived after ${(wire.arriveAt ?? wire.sentAt) - wire.sentAt} ms`;
  if (wire.state === 'held') return 'waiting, offline';
  if (wire.state === 'dropped') return 'not sent';
  return 'in flight';
}

// ---------------------------------------------------------------- Topology

type Point = { x: number; y: number };
const SERVER: Point = { x: 200, y: 92 };
const SPOTS: Record<string, Point> = {
  [YOU.id]: { x: 52, y: 34 },
  [MAYA.id]: { x: 348, y: 34 },
  [PRIYA.id]: { x: 52, y: 150 },
  [SAM.id]: { x: 348, y: 150 },
};

function Topology({
  server,
  pointers,
  hidden,
  toggle,
  paused,
}: {
  server: DemoServer;
  pointers: boolean;
  hidden: Set<string>;
  toggle: (id: string) => void;
  paused: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (paused) return;
    let frame = 0;
    const loop = () => {
      setNow(Date.now());
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(frame);
  }, [paused]);

  const log = server.wireLog(pointers);
  const flying = log.filter((wire) => wire.state === 'in-flight' && !hidden.has(wire.peer));
  const held = new Map<string, number>();
  for (const wire of log) if (wire.state === 'held') held.set(wire.peer, (held.get(wire.peer) ?? 0) + 1);

  return (
    <figure className="dbg-topology">
      <svg viewBox="0 0 400 184" role="img" aria-label="Messages in flight between each person and the server">
        {PEOPLE.map((peer) => {
          const at = SPOTS[peer.id];
          const online = server.isOnline(peer.id);
          return (
            <line
              key={peer.id}
              x1={at.x}
              y1={at.y}
              x2={SERVER.x}
              y2={SERVER.y}
              className={`dbg-link-line ${online ? '' : 'offline'}`}
            />
          );
        })}
        {flying.map((wire) => {
          const at = SPOTS[wire.peer];
          if (!at) return null;
          const span = Math.max(1, (wire.arriveAt ?? wire.sentAt) - wire.sentAt);
          const t = Math.min(1, Math.max(0, (now - wire.sentAt) / span));
          const [from, to] = wire.dir === 'up' ? [at, SERVER] : [SERVER, at];
          const x = from.x + (to.x - from.x) * t;
          const y = from.y + (to.y - from.y) * t;
          const type = wire.message.type;
          return <circle key={wire.seq} cx={x} cy={y} r={type === 'pointer' ? 2.5 : type === 'update' ? 5 : 4} className={`dbg-packet t-${type}`} />;
        })}
        <g className="dbg-node-server">
          <rect x={SERVER.x - 38} y={SERVER.y - 17} width={76} height={34} rx={8} />
          <text x={SERVER.x} y={SERVER.y + 4} textAnchor="middle">
            Server
          </text>
        </g>
        {PEOPLE.map((peer) => {
          const at = SPOTS[peer.id];
          const online = server.isOnline(peer.id);
          const waiting = held.get(peer.id) ?? 0;
          const below = at.y > SERVER.y;
          return (
            <g
              key={peer.id}
              className={`dbg-node ${hidden.has(peer.id) ? 'off' : ''}`}
              role="button"
              tabIndex={0}
              aria-label={`${hidden.has(peer.id) ? 'Show' : 'Hide'} ${peer.name}'s messages`}
              onClick={() => toggle(peer.id)}
              onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && toggle(peer.id)}
            >
              <circle cx={at.x} cy={at.y} r={13} style={{ fill: peerColor(peer.id) }} />
              <text x={at.x} y={at.y + 4} textAnchor="middle" className="dbg-initial">
                {peer.name[0]}
              </text>
              <text x={at.x} y={below ? at.y + 28 : at.y - 19} textAnchor="middle" className="dbg-node-name">
                {peer.name}
                {!online && ' · offline'}
              </text>
              {waiting > 0 && (
                <text x={at.x} y={below ? at.y - 19 : at.y + 28} textAnchor="middle" className="dbg-held">
                  {waiting} waiting
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption>
        <span>
          <i className="dbg-key t-update" /> edit
        </span>
        <span>
          <i className="dbg-key t-init" /> room on joining
        </span>
        {pointers && (
          <span>
            <i className="dbg-key t-pointer" /> cursor
          </span>
        )}
        <span className="dbg-muted">
          {server.latencyMs} ms each way · {flying.length} in flight
        </span>
      </figcaption>
    </figure>
  );
}

// ---------------------------------------------------------------- Document

function Document({
  server,
  cast,
  api,
  elements,
  frozenSeq,
  focus,
  setFocus,
}: {
  server: DemoServer;
  cast: Cast;
  api: ExcalidrawImperativeAPI;
  elements: Map<string, SyncedElement>;
  frozenSeq: number | null;
  focus: string | null;
  setFocus: (id: string | null) => void;
}) {
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const labels = labelsOf(elements.values());
  const lastChange = (id: string) => {
    const kept = history(server, id, frozenSeq).filter((revision) => revision.kept);
    return kept.at(-1);
  };
  const rows = [...elements.values()].sort((a, b) => (lastChange(b.id)?.at ?? 0) - (lastChange(a.id)?.at ?? 0));
  const deleted = rows.filter((element) => element.isDeleted).length;

  const copy = async () => {
    await navigator.clipboard.writeText(JSON.stringify({ elements: rows.map(ordered) }, null, 2));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="dbg-body">
      <div className="dbg-doc-head">
        <p>
          {count(rows.length, 'element')}
          {deleted > 0 && <span className="dbg-muted"> ({deleted} deleted, kept so the deletion syncs)</span>}
        </p>
        <div className="dbg-segment" role="group" aria-label="View">
          <button type="button" aria-pressed={!raw} onClick={() => setRaw(false)}>
            Table
          </button>
          <button type="button" aria-pressed={raw} onClick={() => setRaw(true)}>
            JSON
          </button>
        </div>
        <button type="button" className="dbg-link" onClick={copy}>
          {copied ? 'Copied' : 'Copy JSON'}
        </button>
      </div>
      <p className="dbg-note dbg-pad">
        One register per element: the server keeps the version that wins and drops the rest. The real collab server
        keeps the same elements and saves them to Postgres.
      </p>
      {raw ? (
        <div className="dbg-pad dbg-doc-json">
          <Json value={{ elements: rows }} />
        </div>
      ) : rows.length === 0 ? (
        <p className="demo-empty dbg-pad">The room is empty.</p>
      ) : (
        <>
          <div className="dbg-scroll">
            <table className="dbg-table dbg-elements">
              <thead>
                <tr>
                  <th>Element</th>
                  <th>version</th>
                  <th>versionNonce</th>
                  <th>Written by</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((element) => {
                  const change = lastChange(element.id);
                  const fresh = frozenSeq === null && change !== undefined && Date.now() - change.at < 1200;
                  return (
                    <tr
                      key={element.id}
                      className={`${focus === element.id ? 'focus' : ''} ${fresh ? 'fresh' : ''} ${element.isDeleted ? 'deleted' : ''}`}
                      onClick={() => setFocus(element.id)}
                    >
                      <td>
                        <button type="button" className="dbg-row-button">
                          {nameOf(element, labels)}
                        </button>
                        <span className="dbg-id">{shortId(element.id)}</span>
                      </td>
                      <td className="dbg-num">{element.version}</td>
                      <td className="dbg-num">{element.versionNonce}</td>
                      <td>
                        {change ? (
                          <span className="dbg-peer">
                            <span className="demo-dot" style={{ background: peerColor(change.writer) }} />
                            {personName(change.writer)}
                          </span>
                        ) : (
                          <span className="dbg-muted">before the demo</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {focus && (elements.has(focus) || server.history(focus).length > 0) && (
            <ElementDetail
              id={focus}
              server={server}
              cast={cast}
              api={api}
              elements={elements}
              labels={labels}
              frozenSeq={frozenSeq}
              close={() => setFocus(null)}
            />
          )}
        </>
      )}
    </div>
  );
}

function ElementDetail({
  id,
  server,
  cast,
  api,
  elements,
  labels,
  frozenSeq,
  close,
}: {
  id: string;
  server: DemoServer;
  cast: Cast;
  api: ExcalidrawImperativeAPI;
  elements: Map<string, SyncedElement>;
  labels: Map<string, string>;
  frozenSeq: number | null;
  close: () => void;
}) {
  const onServer = elements.get(id);
  const mine = api.getSceneElementsIncludingDeleted().find((element) => element.id === id) as unknown as
    | SyncedElement
    | undefined;
  const copies: { name: string; peer: string | null; element: SyncedElement | undefined }[] = [
    { name: 'You', peer: YOU.id, element: mine },
    { name: 'Server', peer: null, element: onServer },
    ...cast.peers.map((peer) => ({ name: peer.peer.name, peer: peer.peer.id, element: peer.replica.get(id) })),
  ];
  const revisions = history(server, id, frozenSeq).slice().reverse();
  const show = () => {
    const element = api.getSceneElements().find((candidate) => candidate.id === id);
    if (!element) return;
    api.updateScene({ appState: { selectedElementIds: { [id]: true } } });
    api.scrollToContent(element, { animate: true });
  };

  return (
    <div className="dbg-element">
      <header>
        <strong>{onServer ? nameOf(onServer, labels) : shortId(id)}</strong>
        <span className="dbg-id">{id}</span>
        <span className="dbg-spacer" />
        <button type="button" className="dbg-link" onClick={show}>
          Show on canvas
        </button>
        <button type="button" className="demo-icon" aria-label="Close element" onClick={close}>
          ×
        </button>
      </header>

      <section>
        <h4>Every copy of it</h4>
        <ul className="dbg-copies">
          {copies.map((copy) => (
            <li key={copy.name}>
              <span className="dbg-peer">
                {copy.peer && <span className="demo-dot" style={{ background: peerColor(copy.peer) }} />}
                {copy.name}
              </span>
              {copy.element ? (
                <VersionText version={copy.element.version} nonce={copy.element.versionNonce} />
              ) : (
                <span className="dbg-muted">doesn’t have it</span>
              )}
              <CopyState copy={copy.element} server={onServer} isServer={copy.peer === null} />
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h4>Edits that reached the server</h4>
        {revisions.length === 0 ? (
          <p className="dbg-muted">None during the demo: it was in the drawing the demo started from.</p>
        ) : (
          <ol className="dbg-revisions">
            {revisions.map((revision) => (
              <RevisionRow key={`${revision.seq}`} revision={revision} server={server} />
            ))}
          </ol>
        )}
      </section>

      {onServer && (
        <section>
          <h4>The server’s copy</h4>
          <Json value={onServer} />
        </section>
      )}
    </div>
  );
}

function CopyState({
  copy,
  server,
  isServer,
}: {
  copy: SyncedElement | undefined;
  server: SyncedElement | undefined;
  isServer: boolean;
}) {
  if (isServer) return <span className="dbg-state">the room’s version</span>;
  if (!copy || !server) return <span className="dbg-state" />;
  if (copy.version === server.version && copy.versionNonce === server.versionNonce) {
    return <span className="dbg-state same">same</span>;
  }
  return wins(copy, server) ? (
    <span className="dbg-state ahead">newer: on its way to the server</span>
  ) : (
    <span className="dbg-state behind">older: an update is on its way</span>
  );
}

function RevisionRow({ revision, server }: { revision: Revision; server: DemoServer }) {
  return (
    <li className={revision.kept ? 'kept' : 'lost'}>
      <span className="dbg-time">{seconds(revision.at - server.startedAt)}</span>
      <span className="dbg-peer">
        <span className="demo-dot" style={{ background: peerColor(revision.writer) }} />
        {personName(revision.writer)}
      </span>
      <VersionText version={revision.version} nonce={revision.versionNonce} />
      <span className={`dbg-verdict ${revision.kept ? 'kept' : 'lost'}`}>
        {revision.kept ? 'kept' : 'dropped'}: {revision.reason}
      </span>
      {revision.concurrent && <span className="dbg-tag">concurrent</span>}
    </li>
  );
}

function history(server: DemoServer, id: string, frozenSeq: number | null): readonly Revision[] {
  const all = server.history(id);
  return frozenSeq === null ? all : all.filter((revision) => revision.seq <= frozenSeq);
}

// ---------------------------------------------------------------- Pieces

function VersionText({ version, nonce }: { version: number; nonce: number }) {
  return (
    <span className="dbg-version" title={`version ${version}, versionNonce ${nonce}`}>
      v{version} <span className="dbg-muted">· {nonce}</span>
    </span>
  );
}

function VerdictText({ verdict }: { verdict: Verdict }) {
  return (
    <span className={`dbg-verdict ${verdict.kept ? 'kept' : 'lost'}`}>
      {verdict.kept ? 'kept' : 'dropped'}: {verdict.reason}
      {verdict.concurrent && <span className="dbg-tag">concurrent</span>}
    </span>
  );
}

// The fields the merge reads come first in each element.
const SYNC_KEYS = ['id', 'type', 'version', 'versionNonce', 'isDeleted', 'updated'];
const SYNC_KEY_LINE = /^\s*"(version|versionNonce)":/;

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if ('version' in object && 'versionNonce' in object) {
      for (const key of SYNC_KEYS) if (key in object) out[key] = object[key];
    }
    for (const [key, field] of Object.entries(object)) if (!(key in out)) out[key] = ordered(field);
    return out;
  }
  // Images travel as data URLs: show their start only.
  if (typeof value === 'string' && value.length > 160) return `${value.slice(0, 80)}… (${value.length} characters)`;
  return value;
}

const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;

function Json({ value }: { value: unknown }) {
  const lines = JSON.stringify(ordered(value), null, 2).split('\n');
  return (
    <pre className="dbg-json">
      {lines.map((line, index) => (
        <span key={index} className={SYNC_KEY_LINE.test(line) ? 'dbg-json-sync' : undefined}>
          {highlight(line)}
          {'\n'}
        </span>
      ))}
    </pre>
  );
}

function highlight(line: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of line.matchAll(TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) out.push(line.slice(last, at));
    const [text, string, colon, number, literal] = match;
    if (string !== undefined) {
      out.push(
        <span key={at} className={colon ? 'j-key' : 'j-str'}>
          {string}
        </span>,
      );
      if (colon) out.push(colon);
    } else if (number !== undefined) {
      out.push(
        <span key={at} className="j-num">
          {number}
        </span>,
      );
    } else if (literal !== undefined) {
      out.push(
        <span key={at} className="j-lit">
          {literal}
        </span>,
      );
    } else {
      out.push(text);
    }
    last = at + text.length;
  }
  if (last < line.length) out.push(line.slice(last));
  return out;
}

function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(3)} s`;
}

function bytes(n: number): string {
  return n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`;
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function shortId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 6)}…` : id;
}
