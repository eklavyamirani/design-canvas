import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Rooms } from '../src/rooms.ts';
import { MemoryStore } from '../src/store.ts';

it('closes a room nobody is in after an edit that was refused', async () => {
  const rooms = new Rooms(new MemoryStore());
  const id = await rooms.create('ana');
  let refused: unknown;
  await assert.rejects(
    rooms.use(id, (room) => {
      refused = room;
      throw new Error('refused');
    }),
    /refused/,
  );
  // Opened again from the store, not kept in memory.
  assert.notEqual(await rooms.use(id, (room) => room), refused);
});
