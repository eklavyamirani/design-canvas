import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { SyncedElement } from '../../shared/protocol.ts';
import { SimPeer } from './peer.ts';
import { DemoServer, fingerprint, judge } from './server.ts';

const LATENCY_MS = 5;
const settle = () => new Promise((resolve) => setTimeout(resolve, LATENCY_MS * 6));

function box(version = 1, versionNonce = 1000): SyncedElement {
  return { id: 'box', type: 'rectangle', version, versionNonce, isDeleted: false, x: 0, y: 0 };
}

let server: DemoServer;

function room(): { you: SimPeer; maya: SimPeer } {
  server = new DemoServer({ latencyMs: LATENCY_MS });
  return {
    you: new SimPeer({ id: 'you', name: 'You' }, server),
    maya: new SimPeer({ id: 'maya', name: 'Maya' }, server),
  };
}

function assertConverged(...peers: SimPeer[]): void {
  const expected = fingerprint(server.elements.values());
  for (const peer of peers) assert.equal(fingerprint(peer.replica.values()), expected, peer.peer.name);
}

afterEach(() => server.stop());

describe('DemoServer', () => {
  it('relays an edit, and an edit made after seeing it is not a conflict', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box()]);
    await settle();
    assert.equal(maya.replica.get('box')?.version, 1);
    maya.edit(new Map([['box', { x: 50 }]]));
    await settle();
    you.edit(new Map([['box', { y: 50 }]]));
    await settle();
    assert.deepEqual(server.recentConflicts(), []);
    assert.equal(server.elements.get('box')?.x, 50);
    assert.equal(server.elements.get('box')?.y, 50);
    assertConverged(you, maya);
  });

  it('breaks a tie in version with the lower versionNonce, the same everywhere', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box()]);
    await settle();
    // Both edit version 1 before hearing of the other's edit.
    you.link.send({ type: 'update', elements: [{ ...box(2, 900), x: 10 }] });
    maya.link.send({ type: 'update', elements: [{ ...box(2, 100), x: 99 }] });
    you.replica.set('box', { ...box(2, 900), x: 10 });
    maya.replica.set('box', { ...box(2, 100), x: 99 });
    await settle();
    const [conflict] = server.recentConflicts();
    assert.equal(conflict.kept, 'maya');
    assert.equal(conflict.lost, 'you');
    assert.equal(conflict.reason, 'nonce');
    assert.equal(server.elements.get('box')?.x, 99);
    assertConverged(you, maya);
  });

  it('keeps the edit with the higher version, even when it arrives first', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box()]);
    await settle();
    maya.link.send({ type: 'update', elements: [{ ...box(4, 900), x: 40 }] });
    maya.replica.set('box', { ...box(4, 900), x: 40 });
    await new Promise((resolve) => setTimeout(resolve, 1));
    you.link.send({ type: 'update', elements: [{ ...box(2, 1), x: 20 }] });
    you.replica.set('box', { ...box(2, 1), x: 20 });
    await settle();
    const [conflict] = server.recentConflicts();
    assert.equal(conflict.kept, 'maya');
    assert.equal(conflict.reason, 'version');
    assert.equal(server.elements.get('box')?.x, 40);
    // Your copy took Maya's edit when it arrived, as an editor does.
    assertConverged(you, maya);
  });

  it('merges edits made offline once back online, and counts them as concurrent', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box()]);
    await settle();
    maya.link.setOnline(false);
    for (let x = 1; x <= 3; x++) maya.edit(new Map([['box', { x }]])); // version 4
    you.edit(new Map([['box', { y: 7 }]])); // version 2
    await settle();
    assert.equal(server.elements.get('box')?.y, 7);
    maya.link.setOnline(true);
    await settle();
    assert.equal(server.elements.get('box')?.x, 3);
    const [conflict] = server.recentConflicts();
    assert.equal(conflict.kept, 'maya');
    assert.equal(conflict.lost, 'you');
    assertConverged(you, maya);
  });

  it('delivers messages in the order they were sent when the delay shrinks', async () => {
    const { you, maya } = room();
    await settle();
    server.latencyMs = 40;
    you.add([box()]);
    server.latencyMs = 1;
    you.edit(new Map([['box', { x: 5 }]]));
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(maya.replica.get('box')?.version, 2);
    assert.deepEqual(server.recentConflicts(), []);
  });

  it('logs each message on each link, and links a relayed edit to the one it came from', async () => {
    const { you } = room();
    await settle();
    you.add([box()]);
    await settle();
    const log = server.wireLog();
    const sent = log.find((wire) => wire.dir === 'up' && wire.peer === 'you' && wire.message.type === 'update');
    assert.ok(sent);
    assert.equal(sent.state, 'delivered');
    assert.deepEqual(
      sent.verdicts?.map(({ id, kept, reason }) => ({ id, kept, reason })),
      [{ id: 'box', kept: true, reason: 'new element' }],
    );
    const relayed = log.filter((wire) => wire.cause === sent.seq);
    assert.deepEqual(
      relayed.map((wire) => [wire.dir, wire.peer, wire.state]),
      [['down', 'maya', 'delivered']],
    );
    // Cursor moves are kept apart, and left out unless asked for.
    you.movePointer(10, 10);
    await settle();
    assert.equal(server.wireLog().some((wire) => wire.message.type === 'pointer'), false);
    assert.equal(server.wireLog(true).some((wire) => wire.message.type === 'pointer'), true);
  });

  it('records why an edit was dropped, and keeps every edit in the element history', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box(3, 500)]);
    await settle();
    // An old version, sent after Maya received version 3: dropped, but not
    // concurrent.
    maya.link.send({ type: 'update', elements: [box(2, 1)] });
    await settle();
    const dropped = server.wireLog().find((wire) => wire.peer === 'maya' && wire.dir === 'up');
    assert.deepEqual(dropped?.verdicts?.[0], {
      id: 'box',
      version: 2,
      versionNonce: 1,
      kept: false,
      reason: 'older version',
      had: { version: 3, versionNonce: 500, writer: 'you' },
      concurrent: false,
    });
    assert.equal(server.wireLog().some((wire) => wire.cause === dropped?.seq), false, 'nothing relayed');
    assert.deepEqual(
      server.history('box').map(({ writer, version, kept }) => [writer, version, kept]),
      [
        ['you', 3, true],
        ['maya', 2, false],
      ],
    );
  });

  it('holds messages while a link is offline, and sends them on reconnecting', async () => {
    const { you, maya } = room();
    await settle();
    you.add([box()]);
    await settle();
    maya.link.setOnline(false);
    maya.edit(new Map([['box', { x: 1 }]]));
    maya.movePointer(5, 5);
    const held = server.wireLog(true).filter((wire) => wire.peer === 'maya' && wire.dir === 'up');
    assert.deepEqual(
      held.map((wire) => [wire.message.type, wire.state]),
      [
        ['update', 'held'],
        ['pointer', 'dropped'],
      ],
    );
    maya.link.setOnline(true);
    await settle();
    assert.equal(held[0].state, 'delivered');
  });

  it('judges like wins, and says why', () => {
    assert.deepEqual(judge({ version: 1, versionNonce: 5 }, undefined), { kept: true, reason: 'new element' });
    assert.deepEqual(judge({ version: 3, versionNonce: 9 }, { version: 2, versionNonce: 1 }), {
      kept: true,
      reason: 'higher version',
    });
    assert.deepEqual(judge({ version: 2, versionNonce: 1 }, { version: 2, versionNonce: 9 }), {
      kept: true,
      reason: 'same version, lower versionNonce',
    });
    assert.deepEqual(judge({ version: 2, versionNonce: 9 }, { version: 2, versionNonce: 1 }), {
      kept: false,
      reason: 'same version, higher versionNonce',
    });
    assert.deepEqual(judge({ version: 2, versionNonce: 1 }, { version: 2, versionNonce: 1 }), {
      kept: false,
      reason: 'already has it',
    });
  });
});
