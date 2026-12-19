# Changelog

Notable changes to `copc-tileset-provider`. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html). From 1.0.0
on, a change that breaks the public API — the package root's exports,
`fromUrl`'s options, the provider's members, the error classes and their
`code`s, and the `./worker` subpath — waits for a major version. Before 1.0,
minors could carry behaviour changes, as 0.2.0 did.

## [Unreleased]

## [2.3.1] — 2026-12-19

A file whose coordinate system names no EPSG code of its own opens when its
datum is one the library trusts. No public API changed.

### Fixed

- A file whose WKT names its horizontal system without an EPSG code of its
  own, on a datum the library trusts, opens with nothing but its URL. It used
  to be refused with `CrsCodeNotFoundError`, though that code decides
  nothing: the rule trusts the datum's code, and the points are placed from
  the WKT's numbers. Four of the 33 public COPC files in the hobu-lidar bucket
  were refused this way — autzen.small, autzen.medium, autzen.large and nyc,
  on NAD83(HARN) and NAD83(2011) — and now land within 1.29 m and 0 m of
  PROJ. Taking its own code out of each of EPSG's 5,198 projected and
  geographic 2D systems opens exactly the 3,154 that open with it, at the
  same positions. Such a file is still refused when its datum needs a shift
  or proj4 cannot read its WKT, with `CrsCodeNotFoundError`, since there is
  no code for `CrsDefinitionRequiredError` to name.

## [2.3.0] — 2026-12-19

The first point reaches the screen sooner and a file looks right without any
set-up: a Worker starts as the file opens and no longer runs the projection
for every point, points are sized up to 2 px, and a file with no colour is
coloured by height. No public API changed. Three defaults did, each
described below with how to get the old behaviour back.

### Changed

- `fromUrl` starts one Worker before its first request. A Worker used to
  start when the first tile's bytes arrived, and that tile waited for it; now
  its start-up runs while the file is being opened. In headless Chromium on
  SwiftShader, with 40 ms added to each Range request and 12 interleaved runs
  each, the first point of Autzen reached the screen at a median 1.93 s
  instead of 2.33 s. `spawnWorker` is therefore called once as `fromUrl`
  starts rather than on the first tile, and a Worker it returned is
  terminated if `fromUrl` rejects.
- Points are sized by Cesium's attenuation, capped at 2 px, instead of drawn
  as one pixel each; the globe no longer shows through between them up
  close. On Autzen from 350 m, in headless Chromium at 1280×720, the pixels
  no point covers went from 14.7% to 7.4%. Eye-dome lighting, which Cesium
  turns on together with attenuation, is set off: code that only set
  `pointCloudShading.attenuation = true` and relied on that now has to set
  `eyeDomeLighting = true` as well. All three are fields of
  `provider.tileset.pointCloudShading`, and
  `provider.tileset.pointCloudShading.attenuation = false` restores the
  one-pixel look.
- A file with no colour of its own is coloured by height. LAS point format 6
  has no colour fields and rendered in Cesium's constant dark grey; a file
  whose colour fields are all zero rendered black. Of 33 public files
  surveyed, 12 are the first kind and 4 the second. When the root tile
  arrives and shows the file has no colour, `provider.tileset.style` is now
  set to a height ramp, blue to red, spanning the 1st to 99th percentile of
  that tile's heights. It is set once and only if no style is set by then;
  a style of your own replaces it, and `provider.tileset.style = undefined`
  afterwards restores the bare points. The ramp is computed in the shader in
  single precision, so it moves in steps of about half a metre.
- The Worker no longer runs the projection for every point. For each chunk
  it asks the transform for 22 positions, draws a polynomial through them and
  places the chunk's points with that. A chunk where the polynomial would be
  more than 0.1 mm from the projection — in practice one more than a few
  kilometres wide — is transformed point by point as before. On 1.23 M
  points of Autzen in Node 24, the Worker's time per point went from 1.45 µs
  to 1.05 µs, and of the file's 10.65 M points the furthest from where the
  projection puts it is 1.2 µm away. In headless Chromium on SwiftShader,
  over 20 interleaved runs each, the first point reached the screen at a
  median 1.62 s instead of 1.94 s; the time to finish a view did not change
  there, and neither did the rendered image.

## [2.2.2] — 2026-12-19

A page whose Content-Security-Policy blocks the default Worker now gets
failed tiles with a reason instead of tiles that never load. No public API
changed.

### Fixed

- Under a Content-Security-Policy whose `worker-src` forbids `blob:`, tiles
  no longer wait forever. The browser refuses to start the default Worker,
  which loads from a `blob:` URL, and the pool dropped that Worker without
  failing the tiles waiting for it, so they kept their decode slots and the
  tileset never finished loading. They now fail once no Worker is left to
  serve them, and the error says the Worker failed to start and points to
  `spawnWorker`; before, its message was empty. In headless Chromium with
  `worker-src 'self'`, 2.2.1 had loaded nothing after 400 frames (17 s); the
  tile now fails in 1.2 s.

## [2.2.1] — 2026-12-18

South African Lo-zone files no longer land mirrored on a fresh install, and
a `crs` with `+axis=wsu` places them too. No public API changed.

### Fixed

- Files in the Hartebeesthoek94 Lo zones (EPSG:2046 to 2055, South Africa)
  are placed where they belong. proj4 2.23.0, which a fresh install of 2.2.0
  resolves to, reads their projection (Transverse Mercator, south
  orientated) where 2.21 could not, and keeps its westward and southward
  axes in a field it applies only when asked. The transform never asked, so
  westings were read as eastings and southings as northings, and every point
  landed mirrored across the equator and the central meridian: 5,103 to
  7,042 km off over the ten zones. The transform now has proj4 apply those
  directions. On proj4 2.23 the ten zones open from the file's own WKT and
  land within a millimetre of PROJ. On 2.21 and 2.22, which cannot read
  that WKT, they are still refused with `CrsDefinitionRequiredError`, reason
  `'wkt-unreadable'`.
- A `crs` definition whose axes run west or south, east–west axis first
  (`+axis=wsu`, or the same stated in WKT), is applied with those
  directions. They were dropped, so PROJ's own proj4 string for a Lo zone,
  the kind `CrsDefinitionRequiredError` sends the caller to epsg.io for,
  mirrored the file the same way on every proj4 version. With them, the ten
  zones land within a millimetre of PROJ. Axis order is still not applied:
  x stays the east–west coordinate where a definition lists the north–south
  axis first, as WKT2 does for 1,569 EPSG systems. Over every EPSG projected
  and geographic 2D system as WKT1, ESRI WKT1, WKT2 and PROJ's proj4 string,
  the 27 south-orientated ones are the only ones whose placement changed.

### Changed

- The lockfile pins proj4 2.23.0, so the test suite runs on what a fresh
  install gets. Over EPSG's 5,198 projected and geographic 2D systems, the
  3,154 that open from the file's own WKT on proj4 2.23 all land within
  1.35 m of PROJ, as the 3,143 did on 2.21.

## [2.2.0] — 2026-12-05

Cesium 1.148 is supported. No public API changed.

### Added

- Cesium 1.148 support. The peer range is `>=1.142.0 <1.149.0`. Widening it
  took no code change: every assertion in `tests/cesium-contract.test.ts`
  holds against 1.148.1 unaltered, and 1.142.0, 1.148.0 and 1.148.1 each put
  47 points and 20 lit pixels on a globe whose control run lights none. On
  the codec path, `Resource.js` and `PntsLoader.js` are unchanged. The one
  addition to `Cesium3DTile.js` gives a tile a feature layer when its content
  belongs to a 3D Tiles 1.1 group, and the synthetic tileset declares no
  groups. 1.148.1 makes `Cesium3DTileset.fromUrl` read the JSON first to
  tell a 3D Tiles 2.0 glTF tileset from a plain one; the synthetic tileset is
  plain and takes the path it took before. On a real file with 72 hierarchy
  pages (`autzen-2024-capacity-1000.copc.laz`, camera 1.2 km away), 1.147.0
  and 1.148.1 load the same 102 tiles, 4,608,552 points and 48.18 MB, expand
  the same 38 pages, and fail none.

## [2.1.0] — 2026-11-11

Four fixes found by opening real public files with 2.0.0: a file that vanished
when the camera pulled back, 8-bit colour that rendered black, a file with no
WKT that `crs` could not open, and heights scaled by the wrong unit. The last
one adds an optional field to the `ToWorker` protocol type, hence the minor
version. The Cesium peer range is still `>=1.142.0 <1.148.0`.

### Fixed

- A file no longer disappears when the camera pulls back. The tileset's own
  geometric error was the root tile's, a sixteenth of the file's span, and
  Cesium draws nothing of a tileset whose own error is within
  `maximumScreenSpaceError` on screen. Under the defaults the whole file, root
  tile included, was gone while it was still up to 256 pixels across. The
  tileset's error is now the span itself, so a file goes only once it is
  smaller on screen than `maximumScreenSpaceError` pixels. In headless
  Chromium at 1280×720, Autzen, 1.4 km across, had no tile left at a camera
  range of 9 km; it now keeps its root tile out to 90 km.
- Colour stored as 8-bit values no longer renders black. LAS colour fields
  are 16 bits wide and every value gave its high byte, so a file whose writer
  left values of 0 to 255 in them came out with every point black. A chunk
  now gives the high byte only when one of its colour values exceeds 255, and
  is read as it is otherwise. Over every chunk of four public files, 1,956
  chunks in all, no chunk decided differently from the rest of its file. One
  case is left open: colour sampled at a true 16 bits, in a chunk whose every
  value is 255 or less, comes out too bright where it used to be black. A
  file whose colour is all zeros still renders black.
- A file that stores no WKT opens when `crs` is passed. `fromUrl` refused
  every such file with `WktNotInVlrsError` before it looked at `crs`: it took
  the header's count of extended VLRs as a sign that the WKT was stored
  there, and every COPC file has at least one extended VLR, its hierarchy.
  Without `crs` the file is still refused with `WktNotInVlrsError`, whose
  message now gives the `crs` call to paste instead of saying the WKT is
  probably in an extended VLR. Its `code` and `url` are unchanged.
- Heights are scaled by the unit the file's vertical system states. They were
  scaled by the horizontal system's unit, so a file in metres across and feet
  up had every height 3.28 times what it should be. The root tile of the
  public autzen-2023, in metres across and US survey feet up, spanned 406 to
  616 m of height; it now spans 124 to 188 m, where the same site's file in
  feet both ways already was. A file that names no vertical system, or one
  that states no unit, is scaled by the horizontal unit as before. `crs`
  replaces the horizontal system only, so the file's vertical unit holds with
  it too. A file in international feet across and US survey feet up, Autzen
  among them, moves by two parts per million: under half a millimetre at
  Autzen's greatest height.

### Added

- `metresPerVerticalUnit`, optional, on the `init` message of `ToWorker`. It
  carries the unit of the fix above to the Worker, so that points and the
  main thread's bounding volumes are scaled alike. A Worker that imports
  `copc-tileset-provider/worker` reads it already; only a handler written by
  hand against the protocol types has to forward it.

## [2.0.0] — 2026-11-08

The coordinate system is read from the file. `registerCrs` is gone: most files
open with `fromUrl(url)` alone, and the rest take their definition as a `crs`
option. This breaks the public API, hence the major version.

### Removed

- **Breaking:** `COPCTilesetProvider.registerCrs` and `CrsNotRegisteredError`.
  Every file not in EPSG:4326 had to be registered, even where its own WKT
  already said everything needed to place it. To migrate, delete the
  `registerCrs` call. If `fromUrl` then refuses the file, pass the definition
  you registered as `fromUrl(url, { crs: definition })`.

### Added

- `crs` option on `fromUrl`: a proj4 string or a WKT that replaces the file's
  own description of its horizontal system. It is given per file, so there is
  no process-wide state.
- `CrsDefinitionRequiredError` (`crs-definition-required`), carrying
  `epsgCode` and `reason`: `'datum-shift-unknown'` for a datum EPSG publishes
  no zero shift to WGS 84 for, `'wkt-unreadable'` for a file WKT proj4 cannot
  parse. Its message has the `crs` call to paste and the code's epsg.io page.
- `CrsDefinitionUnusableError` gains the reason `'unreadable'`, for a `crs`
  WKT proj4 cannot parse.

### Changed

- The horizontal system comes from the file's WKT. Only its `PROJCS` node, or
  `GEOGCS` where there is none, reaches proj4: proj4 2.21 throws on the
  compound WKT COPC writers store. And the file is trusted only when that
  system's datum is one EPSG publishes a zero shift to WGS 84 for — 112 datums
  and WGS 84 itself, from EPSG v12.029. proj4 applies no shift a WKT does not
  state, so on any other datum every point would land off with no error:
  Korean 1985 by 379 m, DHDN by 160 m, VN-2000 by 225 m though it sits on the
  WGS 84 ellipsoid. Measured against PROJ 9.8.1 over the 5,198 EPSG projected
  and geographic 2D systems it gives a non-ballpark answer for, the 3,143 this
  rule opens all land within 1.35 m, the furthest being NAD83's CSRS and HARN
  realizations.
- A definition can be WKT. 1.x refused one as an `'alias'`. A WKT whose
  `EXTENSION["PROJ4", …]` names a `+nadgrids` table is refused as
  `'grid-shift'`, as the proj4 string form already was, and a geographic WKT
  keeps its heights in metres rather than taking proj4's `to_meter` of one
  degree on the equator.
- `CrsCodeNotFoundError`'s message offers the `crs` option alongside
  re-writing the file.

## [1.1.1] — 2026-11-03

Installing no longer asks for a Node version. No public API changed.

### Changed

- The package no longer declares `engines`. It said `>=24`, but Node 24 is what
  developing and publishing this library needs, not what using it needs: the
  library runs in the browser. On Node 22, `npm install copc-tileset-provider`
  skipped every release that declared `>=24` and installed 0.3.0, the newest
  one that did not, without a warning. The Node floor a consumer meets is now
  Cesium's own. `devEngines` states Node 24 for contributors, and installing
  the package does not read it.

## [1.1.0] — 2026-11-03

Cesium 1.147 is supported. No public API changed.

### Added

- Cesium 1.147 support. The peer range is `>=1.142.0 <1.148.0`. Widening it
  took no code change: every assertion in `tests/cesium-contract.test.ts`
  holds against 1.147.0 unaltered, and both ends of the range, 1.142.0 and
  1.147.0, put 47 points and 20 lit pixels on a globe whose control run lights
  none. On the codec path, `Resource.js` and `PntsLoader.js` are unchanged,
  and the only behavioural change in `Cesium3DTile.js` is how an implicit
  tileset creates its children; this library builds explicit tilesets. 1.147
  also moves glTF utilities into a new `@cesium/gltf` package, which the
  boundary check already covers: it rejects any `@cesium/*` import outside
  `src/cesium-runtime/`.

## [1.0.1] — 2026-11-01

Slow connections no longer lose tiles. No public API changed, and the Cesium
peer range is still `>=1.142.0 <1.147.0`.

### Fixed

- Slow connections no longer lose tiles. A request used to be abandoned 8 s
  plus 2 s per MiB after it was sent, however steadily its bytes were
  arriving, and a tile whose request failed stayed failed. That clock also
  counted the time a request spent queued in the browser behind others to the
  same host, and the time it spent sharing the link with them, so on a slow
  link healthy reads timed out. On a local server limited to 2 Mbps, the
  Autzen overview lost 32 of its 39 tiles, and the retries grew the bytes
  requested from 13.5 MB to 38.3 MB; at 4 Mbps it lost 17. Now a request is
  abandoned only when nothing, neither headers nor body bytes, has arrived
  for 8 s on any request to the same file. The same runs load all 39 tiles
  with no retries and 13.5 MB requested. A request to a server that has
  stopped sending is still abandoned after 8 s and retried as before.
- `RangeTimeoutError`'s message now says the file sent nothing for that long,
  instead of saying the deadline scales with request size. Its `code` and
  `timeoutMs` are unchanged.

## [1.0.0] — 2026-10-09

The public API is now stable: from here on, a change that breaks it waits
for 2.0. Nothing in it changed for this release — 0.11.1 code keeps
working — and the Cesium peer range is still `>=1.142.0 <1.147.0`.

### Changed

- The Worker bundle is minified before the library inlines it. `dist/index.js`
  carries that bundle as a string, which no consumer's bundler can shrink, so
  a minified consumer build of this library drops from 965 KB to 760 KB
  (295 KB to 255 KB gzipped). Error classes keep their names: an error a
  Worker throws still reads `ZeroPointChunkError`, not a minified letter.
- A Worker starts faster: it decodes its inlined wasm with a plain loop rather
  than a callback per byte, 7.2 ms down to 0.8 ms on an Apple M4 Pro.
- Opening a file, and expanding each hierarchy page after it, builds the
  synthetic tileset faster: every node's corners go through the projection
  once instead of four times. On SoFi's root page (2,599 nodes) that is
  24.4 ms down to 16.8 ms, and the tileset produced is byte-identical.

## [0.11.1] — 2026-10-02

Cesium 1.146 arrived. Widening to it took no code change.

### Added

- Cesium 1.146 support. The peer range is `>=1.142.0 <1.147.0`, and both ends
  are still rendered in a real browser before it is widened: 1.142.0 and
  1.146.0 each put 47 points and 20 lit pixels on a globe whose control run —
  same scene, same 60 frames, no provider — lights none. Nothing on the codec
  path moved. 1.146 moves Cesium's math and utility classes into a new
  `@cesium/core` package, which rewrites the imports at the top of
  `Cesium3DTile.js`, `Resource.js` and `PntsLoader.js` and nothing below them,
  and every assertion in `tests/cesium-contract.test.ts` holds against it
  unaltered. This library imports only from `cesium`, which re-exports the
  moved classes from `@cesium/core` directly, so the deprecation warnings 1.146
  attaches to the old `@cesium/engine` exports do not appear.
- **Noted for the record:** the pairing problem 0.10.1 recorded for 1.144 now
  reaches 1.145. npm pairs `cesium@1.145.0` with `@cesium/engine@26.4.0`, which
  no longer exports 30 names that 1.145 re-exports, so
  `npm install cesium@1.145.0 vite@8` in an empty project fails with 30
  MISSING_EXPORT errors, with nothing of this library installed. Pinning the
  pair that shipped with 1.145.0 builds again:
  `"overrides": { "@cesium/engine": "26.3.0", "@cesium/widgets": "16.2.0" }`.

## [0.11.0] — 2026-09-13

Lighter tiles, on the network and in the browser. A minor rather than a patch,
because a caller can observe every change below: a distant camera refines fewer
tiles, a style no longer runs on the main thread, and picking resolves to a
tile rather than to a point.

### Changed

- **Behaviour:** a tile's bounding volume is now only as tall as the data, not
  as tall as the octree cube COPC pads it into. That cube is as tall as the
  data is broad, so over flat ground most of its height is air — 22 times the
  data's own on Autzen — and Cesium, which refines by the camera's distance to
  the volume, read tiles as near to a camera far above them and refined ones
  the view did not need. Heights are the cube's clamped into the header's
  measured z range, which still holds every point.
- **Behaviour:** styles run on the GPU, and picking resolves to a tile rather
  than to a point. Tiles no longer carry a `BATCH_ID`, which is what made
  Cesium build an object per point as each tile loaded and evaluate every style
  on the main thread, one point at a time. Measured on 1.6 million points on an
  Apple M4 Pro: the first frame after a style change drops from 506 ms to
  17 ms, and the JavaScript heap a load leaves behind from 102 MB to 18 MB.
  `scene.pick` now returns the tile's content instead of the point and its
  properties; `scene.pickPosition` is unaffected.
- **Behaviour:** `GpsTime` is a float32, since WebGL has no double-precision
  vertex attribute. GPS Week Time keeps a step of 1/16 s or finer; Adjusted
  Standard GPS Time, near 3×10⁸ s, keeps a step of 32 s.

## [0.10.1] — 2026-09-09

Cesium 1.145 arrived. Widening to it took no code change; keeping the range's
other end verifiable did.

### Added

- Cesium 1.145 support. The peer range is `>=1.142.0 <1.146.0`, and both ends
  are still rendered in a real browser before it is widened: 1.142.0 and
  1.145.0 each put 47 points and 20 lit pixels on a globe whose control run —
  same scene, same 60 frames, no provider — lights none. Nothing on the codec
  path moved. 1.145 reworks clipping polygons and adds a height-reference
  guard, and every assertion in `tests/cesium-contract.test.ts` holds against
  it unaltered, `Core/Resource.js` byte for byte unchanged from 1.144.
- **Noted for the record:** a pinned `cesium` older than 1.145 does not build,
  and no version of this library can fix it. `cesium` is a re-export of
  `@cesium/engine` and `@cesium/widgets` that names both with a caret, so npm
  pairs an old `cesium` with `@cesium/engine@26.3.0` — which dropped three
  clipping-polygon shaders that 1.142 through 1.144 still re-export.
  `npm install cesium@1.144.0 vite@8` in an empty project fails on that alone,
  with nothing of this library installed. The way out is to pin the pair that
  shipped with the `cesium` you want — for 1.144.0,
  `"overrides": { "@cesium/engine": "26.2.0", "@cesium/widgets": "16.1.1" }`.

### Changed

- The publish smoke installs `@cesium/engine` and `@cesium/widgets` at the
  versions that shipped with the `cesium` it is asked for, via npm `overrides`.
  Until it did, `SMOKE_CESIUM=1.142.0 npm run smoke` died in the consumer's
  Vite build for the upstream reason above, so the range's floor could not be
  rendered at all. Its default is now 1.145.0.

## [0.10.0] — 2026-08-28

The release that lets the streaming rate off its leash. 0.9.0 made merging
real and 0.9.1 stopped it coupling a frame's reads together; this one raises
the admission window they were both waiting on, and bounds the request size
that raising it would otherwise have let grow without limit.

### Changed

- **Behaviour:** up to 18 tile reads per origin may now be in flight at once,
  up from 6. The old value came from the HTTP/1.1 browser connection ceiling,
  a premise CesiumJS itself no longer holds to: its own
  `RequestScheduler.maximumRequestsPerServer` defaults to 18, and its docs put
  HTTP/1 at "6–8" against "an unlimited amount of connections for HTTP/2" —
  which is what a COPC file is served over in practice. Measured on the pinned
  file, this is what the streaming rate was actually waiting on: the round-trip
  waves a full load takes drop from 44 to 13.
- **Behaviour:** a merged Range request will not grow past 4 MiB. Nothing
  bounded its size before, and nothing else can: COPC writes its chunks back to
  back, so a run of them merges at a gap of zero and a waste ratio of zero for
  as long as the run continues — on the pinned file, that is the whole 81 MB
  point region as one request. A single node larger than the limit is still
  read; the limit refuses to grow a span, not to fetch a range.

## [0.9.1] — 2026-08-28

### Fixed

- **A tile no longer waits for the other tiles requested in the same frame.**
  0.9.0's merging handed every read in a batch its bytes only once *all* of
  them had answered, so a frame was paced by its slowest request: a tile whose
  response had already arrived stayed pending, and — because
  `ScheduledRangeResource` returns a tile's byte budget and host slot when its
  read settles — all six of §7's per-origin slots were held until the last
  request landed, turning a rolling six into a lockstep wave. One request in a
  retry wait stalled the tiles beside it that were already done. Each read is
  now answered off its own request. `RangeReader.readMany` returns one promise
  per request rather than a promise of results, which is what makes that
  independence the default rather than something a caller has to arrange.

The release that makes Decision 4's merge real. `0.9.0` rather than `0.4.0`
because the API is where it is meant to be for `1.0`: nothing here adds or
removes a public name, and what changed is how many requests reach the server
and how quickly a failure is reported.

### Changed

- **Behaviour:** tile reads issued in the same frame are now merged into as few
  Range requests as OVERVIEW Decision 4's gap and waste thresholds allow. The
  merging itself always existed; nothing on a production path called it, so
  every tile read a request of its own and `stats().range.requestsSaved` and
  `bytesWasted` could only ever report `0`. Both now carry real numbers, which
  is what §7's merge thresholds are meant to be retuned against.
  Sharing a request changes only when a tile's bytes arrive: each tile takes
  its own merged request's outcome, so one request's failure never fails a tile
  whose own bytes came back, and a cancelled tile is answered — and its byte
  budget and host slot released — the moment Cesium cancels it. The transfer
  itself is abandoned only once every tile sharing it has been cancelled.
- `fromUrl` reads the VLR region and the root hierarchy page concurrently
  instead of one after the other, saving a round trip on open. Still three
  requests, and still no request built on anything but what the one before it
  reported. Either read ends the other the moment it fails, so a failure is
  reported as soon as it is known rather than after the surviving read has run
  out its deadline and retries. A file whose info VLR declares a zero-length
  root page is now refused after one request rather than two.
- **`engines.node` is now `>=24`**, up from `>=22`. This is a browser library,
  so the floor is about the toolchain rather than the runtime a consumer's page
  uses, but it is raised rather than left generous because nothing below 24 is
  built or tested any more: the suite starts Worker threads on `.ts` entry
  points, and publishing needs the npm 11.5.1 that Node 24 bundles and Node 22
  does not.
- Releases publish over OIDC (npm trusted publishing) instead of an automation
  token, which npm withdrew after the May 2026 account compromises. The
  workflow now holds no npm credential, and provenance is attached
  automatically rather than by a `--provenance` flag.

### Fixed

- `npm run build` no longer opens with `rm -rf`, which `cmd.exe` has no command
  for — the build could not run on a Windows checkout without a POSIX `rm`
  earlier on `PATH`. CI now runs `npm run build` on both hosts, so the script
  cannot regress to a POSIX-only shape unnoticed.
- `npm run smoke` runs to the end on Windows. It spawned `mkdir`, which is a
  `cmd.exe` builtin rather than an executable there, so the pre-publish check
  died before reaching anything it exists to judge.

### Internal

No consumer-visible effect, recorded because a reader of the diff will ask.

- A Worker builds its coordinate transform once, at `init`, instead of once per
  chunk. The point is not speed — a build measures 9.9µs against roughly 86ms
  to encode a 30k-point node — but that the transform `init` validated is the
  one every chunk then uses, and that an encode after a failed `init` is now
  refused by structure rather than by a second throw further down.
- The suite has one fixture loader and one fake Range server instead of a copy
  per file, and `OVERVIEW.md` now states what §7's per-host cap counts: admitted
  tile reads, which merging can collapse into fewer connections, so the cap
  bounds connections from above rather than matching them.

## [0.3.0] — 2026-08-27

### Added

- LAS point data record format 6 opens and renders. COPC allows formats 6, 7
  and 8; only 7 and 8 carry colour, and this library refused 6 outright
  because its PNTS encoder wrote an `RGB` section for every tile. The section
  is now written only for a file that has colour, so a format-6 file — common
  for surveyed LiDAR, which often carries no colour at all — loads with every
  batch-table property intact and renders in Cesium's constant dark grey until
  a style gives it a colour.
- `THIRD-PARTY-NOTICES.md`, shipped inside `dist/`. The bundles inline copc,
  laz-perf and proj4, and minification strips the license headers that would
  otherwise have travelled with their code — the published 0.1.x and 0.2.0
  tarballs carried none. Generated from the installed packages by
  `npm run notices`, and asserted current by `tests/manifest.test.ts`.
- A release workflow: pushing a `v*` tag builds, publishes with npm provenance,
  and opens a GitHub Release.

### Changed

- **Behaviour:** a `206` whose `Content-Range` cannot be read is now accepted,
  verified against its status and the exact length of its body, where it
  previously failed with `ContentRangeUnreadableError`. Cross-origin, a browser
  withholds that header unless the server sends
  `Access-Control-Expose-Headers: Content-Range`, and no public COPC dataset
  does — so this refusal excluded every public file from browser use, including
  the Autzen scan this project tests against. What the weaker check cannot
  confirm is *which* bytes came back; a `200` is still refused outright, so the
  whole-file download this rule exists to prevent is unaffected. OVERVIEW
  Decision 4 records the measurement behind the change.
- `ContentRangeUnreadableError` now reports a length mismatch on a response
  whose `Content-Range` was unreadable, carrying `expectedBytes` and
  `receivedBytes`. Its `code` is unchanged. It no longer fires merely because
  the header was absent.
- The demo streams Autzen cross-origin from its public bucket instead of
  serving a copy from its own origin. The copy cost 81 MB per deploy and broke
  the first load after each one, because Pages could not answer a Range for an
  object its CDN had not cached yet.
- `UnsupportedPointFormatError` now means "not a format COPC allows" rather
  than "carries no colour", and its message says which formats would have
  worked. Its `code` and `pointDataRecordFormat` are unchanged; only a caller
  matching on the message text is affected.

## [0.2.0] — 2026-08-25

### Added

- `geoidHeight` option on `fromUrl`. A file storing orthometric heights — most
  surveyed LiDAR — lands at the geoid's separation from the ellipsoid unless
  it is corrected; the pinned Autzen file is 23.3 m out. The option is that
  separation in metres, added after the file's linear-unit scaling, and it
  reaches the tile points, the bounding volumes and the root geometric error
  through the one transform both realms build.
- `CrsGeoidHeightNotFiniteError`. A `NaN` or a string reaching `geoidHeight`
  previously produced `NaN` coordinates and `null` entries in the synthetic
  tileset, without throwing.

### Changed

- **Behaviour:** a file that declares a vertical CRS and is opened without a
  `geoidHeight` now logs a console warning naming the code found, the dataset's
  centre, and the call to paste. It loads as before. Every user of
  geoid-referenced data will see this; pass `geoidHeight: 0` to silence it for
  a file whose heights are already ellipsoidal.
- OVERVIEW §6 narrows its geoid non-goal to *automation*: a caller-supplied
  constant is supported, reading a geoid grid or calling a lookup service is
  still out of scope. proj4js 2.21 carries no vertical grid support (measured),
  so proj4 cannot do this on the library's behalf.

## [0.1.1] — 2026-08-24

### Added

- Cesium 1.144 support. The peer range is `>=1.142.0 <1.145.0`, and both ends
  are verified by render rather than by reasoning
  (`src/cesium-runtime/gate-findings.md`). The floor is measurement, not choice: 1.141
  has no `_runtimeContentCodec` slot, so Decision 2's mechanism does not exist
  there.

## [0.1.0] — 2026-08-23

First published release. `COPCTilesetProvider.fromUrl(url)` streams a static
COPC file into CesiumJS with no pre-tiling step: verified HTTP Range reads,
LAZ decode and coordinate transform in a Worker pool, and a synthetic 3D Tiles
document that hands traversal, caching, styling and picking to Cesium itself.

[Unreleased]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.3.1...HEAD
[2.3.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.2.2...v2.3.0
[2.2.2]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v1.1.1...v2.0.0
[1.1.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.11.1...v1.0.0
[0.11.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.10.1...v0.11.0
[0.10.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.3.0...v0.9.0
[0.3.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/kunyoungparkk/COPCTilesetProvider/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/kunyoungparkk/COPCTilesetProvider/releases/tag/v0.1.0
