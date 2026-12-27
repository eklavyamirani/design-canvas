# Task: finish the MCP drawing tools

Repo: `eklavyamirani/design-canvas`. PR #10 added `draw_diagram`, `update_diagram` and `delete_from_diagram`. The nodes-and-edges design is good: keep it. This is what's left, checked against PR #10 at commit `0762f92`. If the code has moved on, trust the code and tell me what differs.

Two parts: **A** goes into PR #10 before it merges. **B** is a new PR.

## Ground rules

- Never push to `main`: that deploys. I do the merging.
- Match the existing style: pure functions that take elements and return changed ones, thin handlers in `mcp.ts`, `BoardError` for mistakes the caller can fix.
- No `@excalidraw/excalidraw` import on the server. It needs a DOM.
- No change to the WebSocket protocol, database schema or auth. Existing tools keep their names and behaviour, except where A2 makes unknown keys an error.
- Check library and Excalidraw behaviour in the installed source, not from memory.

## Part A: fix in PR #10

### A1. Make edits all or nothing

`edit()` in `server/src/mcp.ts` calls `room.apply()`, which stores what fits, and only then throws "The board is full". Reproduced: with 3 slots left, a 2-node, 1-edge diagram returned an error but left two rectangles and a label on the board.

- Before applying, check the whole batch: `fitsLimit` for each element, and the room's element count after adding the new ids. `room.elements` includes deleted elements, and they count.
- Leave `Room.apply`'s behaviour for editors alone.
- `create_board` calls `room.apply` directly and ignores the result. Cover it too.
- Test: a diagram that crosses the limit returns an error and stores nothing, and a connected editor receives no `update`.

### A2. Reject unknown options

zod strips unknown keys, so `color: 'blue'` on an edge and `fontSize: 40` on a node both reported success and did nothing.

- Use strict objects for nodes, edges and changes. The error names the bad key.
- Check that unknown top-level arguments are refused too.
- Test one bad key for each of nodes, edges and changes.

**Stop here.** Push to PR #10, update its description, and wait for me to merge.

## Part B: new PR, after #10 is merged

Branch from the updated `main`. One commit per item.

### B1. Connector color and routing

- `color` on edges, in `draw_diagram` and `update_diagram`: the named colors plus `#rrggbb`. The pastel fill colors are too pale for a line, so map names to readable stroke colors. Return it from `read_board`.
- With explicit x/y, connectors run straight between centers and can cross other shapes. In my wiring diagram, the GND wire goes through Button 3. Add optional `via: [{ x, y }]` waypoints on edges, and return a `warnings` entry naming any connector that crosses a shape it isn't attached to.
- `via` has to survive later moves. Today `reroute()` recomputes the route of any arrow tagged `by: 'claude'` and would throw the waypoints away.

### B2. Free drawing: `add_elements`

For what isn't a graph, such as a breadboard close-up.

```ts
add_elements({
  board,
  elements: Array<
    | { type: 'rectangle' | 'ellipse' | 'diamond', x, y, width, height, text?, ...style }
    | { type: 'text', x, y, text, fontSize?, align?, ...style }
    | { type: 'line' | 'arrow', points: { x, y }[], ...style }   // canvas coordinates
  >,                    // 1-500
  group?: boolean,      // one Excalidraw group, so it drags as one
  place?: 'absolute' | 'below' | 'right',   // default 'below'
})
// style: stroke, fill (named or #rrggbb), strokeWidth, strokeStyle, opacity, rounded
```

- Reuse `Draft`, `setLabel` and the index handling from `diagram.ts`. Array order is paint order.
- Strict schemas. No `link`, `embeddable`, `iframe` or raw `customData`.
- Say in `INSTRUCTIONS` and the tool descriptions: graphs use `draw_diagram`, anything else uses this.

### B3. `import_excalidraw({ board, content: string, place? })`

- `content` is the text of a `.excalidraw` file or an Excalidraw clipboard payload. Keep the name `content` and the string type: some clients can fill a long text argument from a file.
- **Appends. Never replaces the board.** All or nothing, as in A1.
- New id for every element. Remap `containerId`, `boundElements`, `frameId`, `groupIds` and both bindings. Drop references to anything not in the file. Skip `isDeleted` elements.
- Allowlist element types and fields. Drop `embeddable` and `iframe`, and any `link` that isn't http(s). Reset `version`, `versionNonce` and `index`, keeping the file's paint order.
- Don't tag imported arrows `by: 'claude'`: their routes should be kept when a shape moves, as for arrows a person drew.
- Images: skip with a warning.
- Return a count per type, the bounds and any warnings. Not every id.
- Bad JSON, or JSON that isn't Excalidraw, is a `BoardError`.

**Fixture:** `server/test/fixtures/macropad-wiring.excalidraw`, on the branch `fixtures/macropad-wiring`:

```sh
git fetch origin fixtures/macropad-wiring
git checkout FETCH_HEAD -- server/test/fixtures/macropad-wiring.excalidraw
```

Don't merge that branch. It also holds this prompt, which doesn't belong in `main`.

What's in it: 194 elements (130 ellipses, 26 texts, 21 rectangles, 13 arrows, 4 lines). 14 texts are bound labels. All 13 arrows are bound at both ends: 6 blue `#1971c2`, 4 green `#2f9e44`, 3 orange `#e8590c` and dashed. One group, `mp-closeup`. Its bindings also carry `fixedPoint` and `mode`, which Excalidraw 0.18's plain arrow binding doesn't use, so check what the installed version does with them. Its text is Helvetica, but `view_board` draws everything in Excalifont, so slightly different text widths there are expected.

Test: import it onto a board that already has a note and a diagram. The counts match, no id from the file survives, every binding and `boundElements` entry resolves, arrow colors and dashes are kept, and what was there before is unchanged. Import it twice: no clashes.

### B4. Stable board titles

`list_boards` uses `texts[0]`, and `loadElements` has no `ORDER BY`, so any loose text can become the title after a reload. Mark the text `create_board` makes with `customData.title = true` and prefer it. Fall back to index order for older boards. Test with the elements loaded in reverse order.

## Done means

1. At the root: `npm run check`, `npm test`, `npm run build`. In `server/`: `npm run check`, `npm test`. All pass.
2. Through a real MCP client, you did both of these and **looked at** the `view_board` picture:
   - Imported the fixture. Both halves are there (wiring on the left, breadboard close-up on the right), with colored wires.
   - Drew the wiring with `draw_diagram` using explicit positions, colored edges and `via`. No wire crosses a shape.
3. With a board open in a browser: labels are centred, a colored wire follows a dragged shape, and importing sends nothing back to the server. If you can't open a browser, say so and list what I should check. Don't claim it works.
4. `INSTRUCTIONS` and the README tool list are updated.
5. The PR description lists new tools, behaviour changes, limits, and what you did not test.

Start with part A. Give me a short plan first, with anything here you disagree with, and wait for my OK.
