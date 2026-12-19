# cesium-runtime

The only place in this library that touches CesiumJS. `COPCTilesetProvider.fromUrl(url, options)` (`provider.ts`) opens a COPC file, builds a synthetic 3D Tiles document from it, and installs a codec onto a real `Cesium3DTileset` before handing that tileset back inside the returned `COPCTilesetProvider` — a `scene.primitives.add(...)`-able object that delegates `update`/`updateForPass`/`prePassesUpdate`/`postPassesUpdate`/`destroy` to it, and adds `stats()`, `tileset`, and `extent` of its own. `ScheduledRangeResource` (`resource.ts`) intercepts every tile request Cesium's traversal makes and answers it from the budget instead of the network; `createCodec` (`codec.ts`) turns the bytes that interception admits into `Cesium3DTileContent`, installed onto the private `_runtimeContentCodec` slot (OVERVIEW §3, Decision 2). `signalForRequest` (`cancellation.ts`) turns Cesium's own tile cancellation into an `AbortSignal`, so a tile the camera moved past stops holding its byte budget and host slot. Point styling and classification filters are `Cesium3DTileStyle`'s job. The one style this module sets is the height ramp a file with no colour of its own gets (`elevation-style.ts`), once, when the root tile arrives, and only if the caller has set none.

## What Decision 2's early return shifts onto this module

Decision 2's codec branch is a fast path inside Cesium: reached, it returns before Cesium's own content classification ever runs. That skip is what makes handing back a decoded PNTS for bytes that arrived as LAZ possible at all, and it is also what shifts work from Cesium onto this module. Decision 2 names four fields the codec must set; `codec.ts` explains beside the assignments why two of them are set here and two are left as Cesium's own non-codec path would leave them for a document that declares no `3DTILES_metadata`.

1. **The synthetic tileset's content URIs must be absolute.** A Blob URL resolves relative references against itself, not against the COPC file's own origin, and Cesium's own `getAbsoluteUri` already assumes absolute input. `provider.ts`'s `validateTokenBase` checks the `tokenBase` every content URI is built from: an absolute URI with a scheme, ending in `/`, unchanged by URI normalisation — called once per `fromUrl`, on a value this module generates itself, so a caller never has to satisfy this directly.
2. **The codec sets the tile flags Cesium's classification would otherwise set.** `hasTilesetContent` is only ever set true inside `Cesium3DTile`'s own `preprocess3DTileContent`, the exact call the early return skips. `hasRenderableContent` is different: a tile with a content URI already constructs with it true, and that same block only ever turns it false. `createCodec` sets both explicitly for every tile it builds content for — `hasRenderableContent = true` for a point tile, which is belt-and-braces, and `hasTilesetContent = true` with `hasRenderableContent = false` for a hierarchy page expanded into an external tileset, which is not. Miss either of that second pair and the subtree never opens.
3. **`skipLevelOfDetail` is a tileset construction option, not a codec field.** Cesium's own JSDoc documents a `disableSkipLevelOfDetail` field on the codec, but nothing in 1.142 through 1.148 reads it. `provider.ts` passes `skipLevelOfDetail: false` (Decision 1: ADD refinement already carries full resolution at every depth, so there is no coarser level to skip past) straight to `Cesium3DTileset.fromUrl`'s own options instead.

## Limits worth knowing

Nothing under `src/` proves that any of this renders a point cloud. The suite here is Vitest against real `Cesium3DTileset`/`Resource`/`Model3DTileContent`/`Tileset3DTileContent` instances and an offline regression guard (`tests/cesium-contract.test.ts`) that reads the installed Cesium source directly — neither drives a browser or produces a pixel. `tests/cesium-boundary.test.ts` is narrower still: it only checks that Cesium stays reachable from `src/index.ts` and unreachable from everywhere else.

`COPCTilesetProviderOptions.spawnWorker` is optional: `spawn.ts` builds a `WorkerPort` from the self-contained Worker bundle inlined into the library, so a caller only supplies a factory to escape a `worker-src blob:` CSP, to reuse a Worker they already own, or to run outside a browser — which is how the suite drives it, over a `node:worker_threads` port.

OVERVIEW §3, Decisions 1, 2, and 6.

## Cancellation reaches reads, not decodes

Cesium cancels a tile that is still `LOADING` a frame after it left view, and
`Request.prototype.cancel` does nothing but set `this.cancelled = true`.
`cancellation.ts` wraps that one call — on the instance, never the prototype —
and `ScheduledRangeResource` hands the resulting signal to `RangeReader.read`.

Decodes are left alone deliberately. `Cesium3DTile.js` has two catch blocks
and only one of them consults `cancelled`: the one around the request promise
restores the tile's previous state, while the one around `makeContent` goes
straight to `FAILED`, which is terminal. Aborting a decode would trade a
worker slot for a permanently dead tile. `tests/cesium-contract.test.ts` pins
both blocks, so the day Cesium closes that gap the suite says so.

`COPCTilesetProviderOptions.signal` is a separate channel, for the three reads
`fromUrl` makes before any tile exists. It is not forwarded to tile requests —
scoped to the load, it would otherwise outlive it and cancel everything after.
