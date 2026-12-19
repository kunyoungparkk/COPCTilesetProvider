import { Las } from 'copc';
import { Cesium3DTileset, Rectangle } from 'cesium';
import type { Resource } from 'cesium';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COPCTilesetProvider,
  startWorkerEarly,
  validateTokenBase,
} from '../src/cesium-runtime/provider.js';
import { ScheduledRangeResource } from '../src/cesium-runtime/resource.js';
import { counterForOrigin } from '../src/budget/host-registry.js';
import { resolveCrsDefinition } from '../src/crs/index.js';
import { createTransformFromDefinition } from '../src/crs/worker.js';
import * as crsWorkerModule from '../src/crs/worker.js';
import * as poolModule from '../src/worker/pool.js';
import { createWorkerSet } from '../src/worker/pool.js';
import * as spawnModule from '../src/cesium-runtime/spawn.js';
import type { WorkerPort } from '../src/worker/pool.js';
import { autzenWkt } from './autzen-wkt.js';
import { KOREAN_1985_MODIFIED_CENTRAL_BELT } from './epsg-wkt.js';
import { FILE_URL, fixtureBytes, fixtureFetch, TOTAL_BYTES } from './fixtures.js';
import { FakePort, fakeSpawner } from './worker-pool-fixtures.js';

const load = fixtureBytes;

// Autzen's own horizontal system (EPSG:2992, international feet) as a proj4
// string, the shape a caller passes as `crs` — the same one
// `tests/crs-transform.test.ts` uses.
const OREGON =
  '+proj=lcc +lat_0=41.75 +lon_0=-120.5 +lat_1=43 +lat_2=45.5 ' +
  '+x_0=399999.9999984 +y_0=0 +datum=NAD83 +units=ft +no_defs';

// The pinned fixture's own root node (key 0-0-0-0), read directly out of
// `autzen-root-hierarchy.bin` before this file was written: 61,201 points at
// this offset/length. Real bytes are not needed to prove the request path —
// nothing here decodes them — so the fetch stub below serves this many zero
// bytes for it.
const ROOT_CHUNK = { offset: 79_462_688, length: 763_258 };

// Same pinned value `tests/tileset-build.test.ts` and `tests/tileset-geometric-error.test.ts`
// use for this fixture and this CRS.
const ROOT_GEOMETRIC_ERROR = 88.709_699_234_182_7;

const HEAD = load('autzen-head.bin');
const VLRS = load('autzen-vlrs.bin');
const ROOT_HIERARCHY = load('autzen-root-hierarchy.bin');
const HEADER = Las.Header.parse(HEAD.subarray(0, 375));

// Layout of `autzen-vlrs.bin`, pinned by `tests/copc-wkt.test.ts`: the info
// VLR (54 + 160), then a laszip VLR (54 + 46), then the WKT record — 314
// bytes in, a 54-byte header, then 993 content bytes with no padding.
const WKT_RECORD_START = 314;
const VLR_HEADER_LENGTH = 54;
const WKT_CONTENT_LENGTH = 993;

/**
 * Autzen's own VLR region, with the WKT record's content replaced and its
 * header bytes (userId, recordId, contentLength) reused verbatim — so the
 * file otherwise still parses exactly as Autzen's real one does, up to what
 * coordinate system it names.
 */
function vlrsWithWkt(content: string): Uint8Array {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > WKT_CONTENT_LENGTH) {
    throw new Error('synthetic WKT longer than the pinned record can hold');
  }
  const region = new Uint8Array(VLRS);
  const contentStart = WKT_RECORD_START + VLR_HEADER_LENGTH;
  region.fill(0, contentStart, contentStart + WKT_CONTENT_LENGTH);
  region.set(bytes, contentStart);
  return region;
}

const autzenFetch = () =>
  fixtureFetch([
    { offset: 0, bytes: HEAD },
    { offset: 375, bytes: VLRS },
    { offset: 81_114_146, bytes: ROOT_HIERARCHY },
  ]);

const autzenFetchWithWkt = (wkt: string) =>
  fixtureFetch([
    { offset: 0, bytes: HEAD },
    { offset: 375, bytes: vlrsWithWkt(wkt) },
    { offset: 81_114_146, bytes: ROOT_HIERARCHY },
  ]);

/**
 * Autzen as a file that declares no coordinate system: the header counts two
 * VLRs and starts its point data where the WKT record began, so the region
 * holds the info and laszip records and nothing else. This is the shape a real
 * one has (measured: denver-airport-2018 in the public hobu-lidar bucket),
 * down to the one extended VLR every COPC file carries, its hierarchy.
 */
const autzenFetchWithoutWkt = () => {
  const head = new Uint8Array(HEAD);
  const view = new DataView(head.buffer);
  // LAS 1.4 header: offset to point data at byte 96, number of VLRs at 100.
  view.setUint32(96, HEADER.headerLength + WKT_RECORD_START, true);
  view.setUint32(100, 2, true);
  return fixtureFetch([
    { offset: 0, bytes: head },
    { offset: 375, bytes: VLRS },
    { offset: 81_114_146, bytes: ROOT_HIERARCHY },
  ]);
};

/** Adds the root node's own chunk, so a tile fetch through the real tileset has somewhere to land. */
const autzenFetchWithRootChunk = () =>
  fixtureFetch([
    { offset: 0, bytes: HEAD },
    { offset: 375, bytes: VLRS },
    { offset: 81_114_146, bytes: ROOT_HIERARCHY },
    { offset: ROOT_CHUNK.offset, bytes: new Uint8Array(ROOT_CHUNK.length) },
  ]);

/**
 * `fromUrl` starts one Worker as it opens. None of these tests admits a decode
 * job, so the port is never posted a task and an inert one is enough.
 */
const spawnWorker = (): WorkerPort => new FakePort();

/** A tile's content resource, reached the way `Cesium3DTile.js:278` sets it. */
function contentResourceOf(tile: unknown): unknown {
  return (tile as { _contentResource: unknown })._contentResource;
}

// Every `fromUrl` in this file loads the pinned Autzen fixture, whose WKT
// declares vertical CRS EPSG:6360 — so a call that omits `geoidHeight` warns
// correctly (that is the behaviour under test elsewhere in this file), and
// without this the warning prints on every one of those runs. Mocked at the
// file level, rather than per test, so the `geoidHeight` describe block below
// can assert on the same spy instead of installing a second one.
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe('COPCTilesetProvider.fromUrl', () => {
  it('issues exactly three requests before the tileset exists (§4)', async () => {
    const { fetch, ranges } = autzenFetch();

    await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    // Matches tests/copc-open.test.ts's own pin for this fixture exactly:
    // metadata (header + info VLR), the rest of the VLR region, the root
    // hierarchy page. Nothing else — no tile content is requested without a
    // render loop to drive traversal.
    expect(ranges).toEqual(['bytes=0-588', 'bytes=375-1735', 'bytes=81114146-81123041']);
  });

  it('rejects with CrsDefinitionRequiredError, carrying the code and a copy-pasteable crs call', async () => {
    const wkt = KOREAN_1985_MODIFIED_CENTRAL_BELT;

    await expect(
      COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetchWithWkt(wkt).fetch }),
    ).rejects.toMatchObject({ code: 'crs-definition-required', epsgCode: 5174 });

    await expect(
      COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetchWithWkt(wkt).fetch }),
    ).rejects.toThrow("\n    COPCTilesetProvider.fromUrl(url, { crs: '");
  });

  // The fix both CRS errors name has to work on the very file each refuses.
  it('opens a file it would refuse once crs is passed, and hands that definition on', async () => {
    const poolSpy = vi.spyOn(poolModule, 'createWorkerPool');
    try {
      for (const wkt of [KOREAN_1985_MODIFIED_CENTRAL_BELT, 'PROJCS["x",UNIT["foot",0.3048]]']) {
        await COPCTilesetProvider.fromUrl(FILE_URL, {
          spawnWorker,
          fetch: autzenFetchWithWkt(wkt).fetch,
          crs: OREGON,
        });
      }

      expect(poolSpy.mock.calls.map((call) => call[0].definition)).toEqual([OREGON, OREGON]);
    } finally {
      poolSpy.mockRestore();
    }
  });

  it('rejects with CrsCodeNotFoundError when the WKT names no horizontal authority', async () => {
    const { fetch } = autzenFetchWithWkt('PROJCS["x",UNIT["foot",0.3048]]');

    await expect(
      COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch }),
    ).rejects.toMatchObject({ code: 'crs-code-not-found' });
  });

  // A file with no WKT is the one that needs `crs` most: nothing else can say
  // where its points are.
  it('opens a file that stores no WKT once crs is passed', async () => {
    const { fetch, ranges } = autzenFetchWithoutWkt();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch, crs: OREGON });

    expect(provider.tileset.root.geometricError).toBeCloseTo(ROOT_GEOMETRIC_ERROR, 9);
    // The VLR region read stops where the header says the point data starts,
    // so the fixture really was read as a file with two VLRs.
    expect(ranges).toEqual(['bytes=0-588', 'bytes=375-688', 'bytes=81114146-81123041']);
  });

  it('rejects a file that stores no WKT, naming it and the crs call that opens it', async () => {
    const open = () =>
      COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetchWithoutWkt().fetch });

    await expect(open()).rejects.toMatchObject({ code: 'wkt-not-in-vlrs', url: FILE_URL });
    await expect(open()).rejects.toThrow("\n    COPCTilesetProvider.fromUrl(url, { crs: '");
  });

  it('refuses a relative url before issuing a single request', async () => {
    const { fetch, ranges } = autzenFetch();
    const { spawn, ports } = fakeSpawner();

    // Measured before this check existed: all three bootstrap requests
    // succeeded and the call then died in `ScheduledRangeResource`'s
    // constructor with `TypeError: Invalid URL` — a message naming no file,
    // and in a browser carrying no `code` to branch on (Decision 6).
    await expect(
      COPCTilesetProvider.fromUrl('/data/autzen.copc.laz', { spawnWorker: spawn, fetch }),
    ).rejects.toMatchObject({ code: 'invalid-source-url', url: '/data/autzen.copc.laz' });

    // The point of checking at the entry rather than where the origin is
    // first needed: the failure costs nothing.
    expect(ranges).toEqual([]);
    expect(ports).toEqual([]);

    // The url appears twice — named as the input, and again inside a call the
    // caller can paste as-is.
    await expect(
      COPCTilesetProvider.fromUrl('/data/autzen.copc.laz', { spawnWorker, fetch }),
    ).rejects.toThrow('new URL("/data/autzen.copc.laz", location.href).href');
  });

  it('gives two providers built from the same file different tokenBase values', async () => {
    const one = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetch().fetch });
    const other = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetch().fetch });

    // The root's own content URI carries this provider's tokenBase. A
    // collision here is exactly what the registry-keying design warns about:
    // two tilesets whose registries would answer each other's requests.
    const oneUri = (contentResourceOf(one.tileset.root) as { url: string }).url;
    const otherUri = (contentResourceOf(other.tileset.root) as { url: string }).url;

    expect(oneUri).not.toBe(otherUri);
  });

  it('starts one Worker before the first request', async () => {
    const { fetch, ranges } = autzenFetch();
    const { spawn } = fakeSpawner();
    const requestsWhenSpawned: number[] = [];

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker: () => {
        requestsWhenSpawned.push(ranges.length);
        return spawn();
      },
      fetch,
    });

    // Starting a Worker is work the browser does on its own, so it can run
    // while this call waits on its three reads. Started any later — once the
    // file is open, or when the first tile's bytes arrive — it runs
    // alongside the first frames instead, and that tile waits for it.
    expect(requestsWhenSpawned).toEqual([0]);

    provider.destroy();
  });

  it('hands that Worker to the pool once the file is open, rather than starting a second', async () => {
    const { spawn, ports } = fakeSpawner();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker: spawn,
      fetch: autzenFetch().fetch,
    });

    // One, not the pool: the rest still spawn on demand.
    expect(ports).toHaveLength(1);
    expect(ports[0]?.posted.map((message) => message.kind)).toEqual(['init']);

    provider.destroy();
    expect(ports[0]?.terminated).toBe(true);
  });

  it('terminates that Worker when the file does not open', async () => {
    const { spawn, ports } = fakeSpawner();

    await expect(
      COPCTilesetProvider.fromUrl(FILE_URL, {
        spawnWorker: spawn,
        fetch: autzenFetchWithWkt(KOREAN_1985_MODIFIED_CENTRAL_BELT).fetch,
      }),
    ).rejects.toMatchObject({ code: 'crs-definition-required' });

    // No provider came back, so nothing else could ever stop it.
    expect(ports.map((port) => port.terminated)).toEqual([true]);
    expect(ports[0]?.posted).toEqual([]);
  });

  it('starts a fresh Worker when the first one failed before the file opened', async () => {
    const { spawn, ports } = fakeSpawner();
    const { fetch } = autzenFetch();
    let failed = false;

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker: spawn,
      // The Worker fails while the first read is in flight — when a browser
      // that refuses its script says so.
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (!failed) {
          failed = true;
          ports[0]?.raiseError(new Error('the Worker failed to start'));
        }
        return fetch(input, init);
      }) as typeof globalThis.fetch,
    });

    // The pool was not listening yet, so it must not be handed a port that
    // will never answer `init`: a tile given to it would wait forever.
    expect(ports).toHaveLength(2);
    expect(ports[0]?.terminated).toBe(true);
    expect(ports[0]?.posted).toEqual([]);
    expect(ports[1]?.posted.map((message) => message.kind)).toEqual(['init']);

    provider.destroy();
  });

  it('still opens when that Worker cannot be made', async () => {
    // Nothing is waiting on it yet, so there is no tile to fail; the first
    // decode job spawns again and reports the failure where it has always
    // been reported. Running from source takes this path on every `fromUrl`
    // without a `spawnWorker`: no Worker is bundled.
    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker: () => {
        throw new Error('no Worker here');
      },
      fetch: autzenFetch().fetch,
    });

    expect(provider.tileset).toBeInstanceOf(Cesium3DTileset);
    provider.destroy();
  });

  it('reaches the tileset through a ScheduledRangeResource, not a plain one', async () => {
    const { fetch } = autzenFetch();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    // This is the property the design's own measured section calls the
    // silent failure: a tileset built from the Blob URL as a bare string
    // gets a plain `Resource` for every tile, and `copc://…` would reach the
    // network. Asserting the class here is what would catch that mutation —
    // it fails faster than the composition test below and names the cause
    // more directly, so it stays even though that test subsumes it.
    expect(contentResourceOf(provider.tileset.root)).toBeInstanceOf(ScheduledRangeResource);
  });

  it('installs the codec on _runtimeContentCodec', async () => {
    const { fetch } = autzenFetch();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    // Decision 2's whole extension point. Nothing else in this suite reads
    // this field, so a dropped or misspelled assignment (`_notInstalled`,
    // say) would otherwise fail every tile at runtime with no test noticing.
    const codec = (provider.tileset as unknown as { _runtimeContentCodec?: { createContent?: unknown } })
      ._runtimeContentCodec;
    expect(typeof codec?.createContent).toBe('function');
  });

  it('fetches the root tile content through the real tileset, live registry, and shared budget', async () => {
    const { fetch, ranges } = autzenFetchWithRootChunk();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    // The root's own geometric error, from the file's measured span — a
    // construction mistake (a stray unit conversion, an unapplied divisor)
    // is invisible to an `instanceof` check but not to this number. It is
    // `ROOT_GEOMETRIC_ERROR` but for its ninth decimal: that constant is
    // measured with heights in the horizontal system's international feet,
    // and this file's vertical system says US survey feet, two parts per
    // million longer, which lifts the corner the span is measured from.
    expect(provider.tileset.root.geometricError).toBeCloseTo(88.709_699_237_650_9, 9);

    const resource = contentResourceOf(provider.tileset.root) as ScheduledRangeResource;
    const bytes = await resource.fetchArrayBuffer();

    // Proves what `instanceof` cannot: the URI `buildTileset` minted for this
    // node is present in the *live* registry the resource actually holds,
    // the budget admitted the request, the reader turned it into a real
    // fourth Range read, and the bytes came back the right size.
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect((bytes as ArrayBuffer).byteLength).toBe(ROOT_CHUNK.length);
    expect(ranges).toEqual([
      'bytes=0-588',
      'bytes=375-1735',
      'bytes=81114146-81123041',
      `bytes=${ROOT_CHUNK.offset}-${ROOT_CHUNK.offset + ROOT_CHUNK.length - 1}`,
    ]);

    // Reads through `stats()`, not through the fetch above's own success —
    // if the interceptor and `stats()` were wired to two different `Budget`
    // instances, the fetch above would still have succeeded (its own budget
    // admitted it) while this would read back `0`.
    const stats = provider.stats();
    expect(stats.range.requests).toBe(4);
    expect(stats.budget.rangeBody.admitted).toBe(1);
    expect(stats.budget.hostRequests.admitted).toBe(1);
  });

  // Decision 4's merge, proven where it actually has to happen: through the
  // provider's own interception, not against a reader a test constructed.
  // `tests/range-coalescing-reader.test.ts` covers the merging itself; what
  // this pins is that `fromUrl` puts a coalescing reader on the tile path at
  // all — measured by mutation, handing `InterceptContext` the bare reader
  // instead breaks nothing else in this suite.
  it('merges two tiles requested in one tick into a single Range request', async () => {
    const { fetch, ranges } = fixtureFetch([
      { offset: 0, bytes: HEAD },
      { offset: 375, bytes: VLRS },
      { offset: 81_114_146, bytes: ROOT_HIERARCHY },
      // The two chunks this fixture's root page places first in the file,
      // back to back with no gap (keys 4-2-0-0 and 4-0-2-0).
      { offset: 1744, bytes: new Uint8Array(192_613 + 157_238) },
    ]);

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });
    try {
      // Built the way Cesium builds a tile's content resource — derived from
      // the tileset's own — so both reads go through the one interception
      // path a real traversal uses.
      const base = contentResourceOf(provider.tileset.root) as Resource;
      const tokenBase = base.url.slice(0, -'n/0-0-0-0'.length);
      const first = base.getDerivedResource({ url: `${tokenBase}n/4-2-0-0` });
      const second = base.getDerivedResource({ url: `${tokenBase}n/4-0-2-0` });

      // Same tick, which is what Cesium's own `requestTiles` loop does.
      const [a, b] = await Promise.all([first.fetchArrayBuffer(), second.fetchArrayBuffer()]);

      expect(a?.byteLength).toBe(192_613);
      expect(b?.byteLength).toBe(157_238);
      // Four requests, not five: the two tiles arrived as one merged read.
      expect(ranges).toEqual([
        'bytes=0-588',
        'bytes=375-1735',
        'bytes=81114146-81123041',
        'bytes=1744-351594',
      ]);
      expect(provider.stats().range.requestsSaved).toBe(1);
    } finally {
      provider.destroy();
    }
  });

  // The same isolation as `tests/range-reader.test.ts`'s group test, pinned
  // where the consequence lives: a tile Cesium fails goes to FAILED, which
  // `requestContent` never revisits, so a tile whose own bytes arrived must
  // never inherit a neighbour's failure. Here the two tiles are far enough
  // apart to plan into separate groups, and only one of them is served.
  it('answers a tile whose group succeeded even when another group in the batch failed', async () => {
    const { fetch, ranges } = fixtureFetch([
      { offset: 0, bytes: HEAD },
      { offset: 375, bytes: VLRS },
      { offset: 81_114_146, bytes: ROOT_HIERARCHY },
      // 4-2-0-0 alone. 4-0-14-0 sits 157 KB past its end, inside the 256 KiB
      // gap threshold, so the two would merge — `ROOT_CHUNK` at 79 MB is the
      // one that cannot, which is why it is the tile left unserved.
      { offset: 1744, bytes: new Uint8Array(192_613) },
    ]);

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });
    try {
      const base = contentResourceOf(provider.tileset.root) as Resource;
      const tokenBase = base.url.slice(0, -'n/0-0-0-0'.length);
      const served = base.getDerivedResource({ url: `${tokenBase}n/4-2-0-0` });
      // The fixture serves no slice covering this one, so its own request
      // throws inside the stub — a failure of that group and of nothing else.
      const unserved = base.getDerivedResource({ url: `${tokenBase}n/0-0-0-0` });

      const [ok, failure] = await Promise.allSettled([
        served.fetchArrayBuffer(),
        unserved.fetchArrayBuffer(),
      ]);

      expect(ok.status).toBe('fulfilled');
      expect(ok.status === 'fulfilled' ? ok.value?.byteLength : undefined).toBe(192_613);
      expect(failure.status).toBe('rejected');

      // Two groups, two requests: nothing was merged away, and the served
      // tile's own request really did go out.
      expect(ranges).toContain('bytes=1744-194356');
    } finally {
      provider.destroy();
    }
  });

  // The per-host slot registry is process-wide module state keyed by origin,
  // and the first call for an origin fixes its capacity. Claiming this file's
  // own origin at capacity 0 before the provider exists means the tile fetch
  // below can only be admitted if the interceptor asks about the *right*
  // origin — which is the one thing an `instanceof` check on the resource
  // cannot tell. A provider that derived its origin from anything else would
  // sail past a full host.
  it('admits a tile against the origin the file came from, not some other one', async () => {
    const { fetch } = autzenFetchWithRootChunk();
    // Its own host, because the registry is keyed by origin and the first
    // call for one fixes its capacity for the whole process — another test
    // in this file has already claimed the shared one at §7's six.
    const url = 'https://full-host.example/autzen.copc.laz';
    counterForOrigin(new URL(url).origin, 0);

    const provider = await COPCTilesetProvider.fromUrl(url, { spawnWorker, fetch });
    const resource = contentResourceOf(provider.tileset.root) as ScheduledRangeResource;

    await expect(resource.fetchArrayBuffer()).rejects.toMatchObject({
      code: 'range-request-rejected',
    });
    expect(provider.stats().budget.hostRequests.rejected).toBe(1);
  });

  it('constructs Cesium3DTileset and the Worker pool with the options this design specifies', async () => {
    const tilesetSpy = vi.spyOn(Cesium3DTileset, 'fromUrl');
    const poolSpy = vi.spyOn(poolModule, 'createWorkerPool');
    try {
      await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch: autzenFetch().fetch });

      // Decision 1: ADD refinement carries full resolution at every depth
      // already, so `skipLevelOfDetail` stays at Cesium's own default.
      expect(tilesetSpy.mock.calls[0]?.[1]).toMatchObject({
        skipLevelOfDetail: false,
        maximumScreenSpaceError: 16,
      });
      // The definition resolved from the file's own WKT, not a WGS84
      // fallback — this is the main-thread-resolution handoff Decision 3
      // exists to make; and §7's default pool size, taken here rather than
      // from `tileset` (which knows nothing about the Worker pool at all).
      expect(poolSpy.mock.calls[0]?.[0]).toMatchObject({
        definition: resolveCrsDefinition(await autzenWkt()),
        size: 4,
      });
    } finally {
      tilesetSpy.mockRestore();
      poolSpy.mockRestore();
    }

    const tilesetSpy2 = vi.spyOn(Cesium3DTileset, 'fromUrl');
    const poolSpy2 = vi.spyOn(poolModule, 'createWorkerPool');
    try {
      await COPCTilesetProvider.fromUrl(FILE_URL, {
        spawnWorker,
        fetch: autzenFetch().fetch,
        maximumScreenSpaceError: 4,
        workerPoolSize: 2,
      });

      expect(tilesetSpy2.mock.calls[0]?.[1]).toMatchObject({ maximumScreenSpaceError: 4 });
      expect(poolSpy2.mock.calls[0]?.[0]).toMatchObject({ size: 2 });

      // OVERVIEW §7 sets the decode budget at pool size x 2, so it has to
      // follow the size this provider was given rather than staying at the
      // literal that happens to be right for the default pool of 4. A pool
      // throttled below the concurrency it was asked for is invisible from
      // `size` alone.
      const budget = poolSpy2.mock.calls[0]?.[0]?.budget;
      for (let job = 0; job < 4; job++) {
        expect(budget?.acquireDecodeJob().verdict).toBe('admitted');
      }
      expect(budget?.acquireDecodeJob().verdict).toBe('deferred');
    } finally {
      tilesetSpy2.mockRestore();
      poolSpy2.mockRestore();
    }
  });

  it('sizes points by attenuation, capped at 2 px, with eye-dome lighting off', async () => {
    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch: autzenFetch().fetch,
    });

    // Read off the tileset rather than the options handed to Cesium: these
    // are the fields a caller changes to get a different look.
    const shading = provider.tileset.pointCloudShading;
    expect(shading.attenuation).toBe(true);
    expect(shading.maximumAttenuation).toBe(2);
    // Cesium's own default is `true`, and it takes effect the moment
    // attenuation is on.
    expect(shading.eyeDomeLighting).toBe(false);

    provider.destroy();
  });

  it("computes extent from the header's measured min/max, not the octree cube", async () => {
    const { fetch } = autzenFetch();

    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    // Independently derived from the same fixture's own header and the same
    // (separately verified, tests/crs-transform.test.ts) CRS transform,
    // rather than by calling anything provider.ts itself exports — so this
    // does not just check the implementation against itself.
    const transform = createTransformFromDefinition(resolveCrsDefinition(await autzenWkt()));
    const [minX, minY] = HEADER.min;
    const [maxX, maxY] = HEADER.max;
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    for (const [x, y] of [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ] as const) {
      const [lon, lat] = transform.toWgs84(x, y, 0);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
    }
    const expected = Rectangle.fromDegrees(west, south, east, north);

    // 9 decimal places of a radian is sub-millimetre on the ground — tight
    // enough that the octree cube (§7's own padded, synthetic bounding
    // volume, hundreds of metres off on this fixture) cannot pass it by
    // accident.
    expect(provider.extent.west).toBeCloseTo(expected.west, 9);
    expect(provider.extent.south).toBeCloseTo(expected.south, 9);
    expect(provider.extent.east).toBeCloseTo(expected.east, 9);
    expect(provider.extent.north).toBeCloseTo(expected.north, 9);
  });

  it('passes a non-default maximumScreenSpaceError through to the tileset', async () => {
    // 4, not 16: §7's own default is also Cesium's own default
    // (`Cesium3DTileset.js`'s own `options.skipLevelOfDetail ?? false`-style
    // fallback), so asserting the default value alone cannot fail even
    // against an implementation that never forwards the option at all — the
    // spy-based test above checks that case instead, on the actual argument
    // this code constructs rather than on a coincidence of two defaults
    // agreeing.
    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch: autzenFetch().fetch,
      maximumScreenSpaceError: 4,
    });

    expect(provider.tileset.maximumScreenSpaceError).toBe(4);
  });
});

describe('providers on the bundled Worker', () => {
  it('share its Workers: a second provider starts none of its own', async () => {
    const { spawn, ports } = fakeSpawner();
    const spy = vi.spyOn(spawnModule, 'bundledWorkers').mockReturnValue(createWorkerSet(spawn));
    try {
      const one = await COPCTilesetProvider.fromUrl(FILE_URL, { fetch: autzenFetch().fetch });
      const two = await COPCTilesetProvider.fromUrl(FILE_URL, { fetch: autzenFetch().fetch });

      expect(ports).toHaveLength(1);
      one.destroy();
      expect(ports[0]?.terminated).toBe(false);
      two.destroy();
      expect(ports[0]?.terminated).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('leave a provider given spawnWorker with Workers of its own', async () => {
    const shared = fakeSpawner();
    const own = fakeSpawner();
    const spy = vi.spyOn(spawnModule, 'bundledWorkers').mockReturnValue(createWorkerSet(shared.spawn));
    try {
      const bundled = await COPCTilesetProvider.fromUrl(FILE_URL, { fetch: autzenFetch().fetch });
      const custom = await COPCTilesetProvider.fromUrl(FILE_URL, {
        spawnWorker: own.spawn,
        fetch: autzenFetch().fetch,
      });

      expect(shared.ports).toHaveLength(1);
      expect(own.ports).toHaveLength(1);
      custom.destroy();
      expect(own.ports[0]?.terminated).toBe(true);
      expect(shared.ports[0]?.terminated).toBe(false);
      bundled.destroy();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('startWorkerEarly', () => {
  it('hands its port over once', () => {
    const { spawn, ports } = fakeSpawner();
    const early = startWorkerEarly(spawn);

    expect(early.take()).toBe(ports[0]);
    // The pool asks for a port each time it adds a Worker. Handed the same
    // one again, it would run two slots on one Worker.
    expect(early.take()).toBeUndefined();
    expect(ports).toHaveLength(1);
  });

  it('leaves a port it handed over alone', () => {
    const { spawn, ports } = fakeSpawner();
    const early = startWorkerEarly(spawn);
    early.take();

    // Both are the pool's business now: it hears the same error and decides
    // what becomes of the port and the task on it.
    ports[0]?.raiseError(new Error('crashed mid-task'));
    early.discard();

    expect(ports[0]?.terminated).toBe(false);
  });
});

describe('validateTokenBase', () => {
  it('accepts the shape the provider always generates', () => {
    expect(() => validateTokenBase('copc://a1b2c3/')).not.toThrow();
  });

  it('refuses a relative tokenBase', () => {
    expect(() => validateTokenBase('copc/a1b2c3/')).toThrow(
      expect.objectContaining({
        code: 'invalid-token-base',
        message: expect.stringContaining('must be an absolute URI with a scheme'),
      }),
    );
  });

  it('refuses a tokenBase missing its trailing "/"', () => {
    expect(() => validateTokenBase('copc://a1b2c3')).toThrow(
      expect.objectContaining({
        code: 'invalid-token-base',
        message: expect.stringContaining('must end with "/"'),
      }),
    );
  });

  it('refuses a tokenBase URI normalisation would rewrite', () => {
    // Absolute and trailing-slashed, so the two checks above both pass — and
    // still wrong, because the registry is keyed on the string handed in
    // while Cesium resolves content URIs through `getAbsoluteUri`, which
    // normalises. `%20` is what the space below becomes there, so every
    // lookup would miss.
    expect(() => validateTokenBase('copc://a1b2c3/x y/')).toThrow(
      expect.objectContaining({
        code: 'invalid-token-base',
        message: expect.stringContaining('"copc://a1b2c3/x%20y/"'),
      }),
    );
  });
});

// `ProviderStats`'s two registry numbers are read live off the objects the
// codec keeps mutating. A snapshot taken at construction would satisfy every
// other test in this file — measured by mutation: replacing
// `this.#hierarchyPagesExpanded.count` with a literal `0` broke nothing until
// this block existed.
describe('what the registry numbers measure', () => {
  // Entry 38 of the pinned root page is the deepest one it names (depth 5),
  // and the page names nothing deeper — so rewriting it as a page pointer
  // cannot orphan a descendant the page already listed. The page keeps its
  // declared 8,896 bytes, which is what the info VLR says to read.
  const DEEPEST_ENTRY = 38;
  const ENTRY_BYTES = 32;
  const SUB_PAGE_OFFSET = 81_000_000;
  const SUB_CHUNK = { offset: 79_000_000, length: 512, pointCount: 91 };

  /** The root page with its deepest entry turned into a pointer at a sub-page. */
  function rootWithPagePointer(): { page: Uint8Array; key: readonly number[] } {
    const page = new Uint8Array(ROOT_HIERARCHY);
    const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
    const at = DEEPEST_ENTRY * ENTRY_BYTES;
    const key = [
      view.getInt32(at, true),
      view.getInt32(at + 4, true),
      view.getInt32(at + 8, true),
      view.getInt32(at + 12, true),
    ];
    view.setBigUint64(at + 16, BigInt(SUB_PAGE_OFFSET), true);
    view.setInt32(at + 24, ENTRY_BYTES, true);
    view.setInt32(at + 28, -1, true); // COPC 1.0: -1 means "this is a page"
    return { page, key };
  }

  /** One point node, one level below `key` — what the sub-page contains. */
  function subPage(key: readonly number[]): Uint8Array {
    const bytes = new Uint8Array(ENTRY_BYTES);
    const view = new DataView(bytes.buffer);
    view.setInt32(0, (key[0] ?? 0) + 1, true);
    view.setInt32(4, (key[1] ?? 0) * 2, true);
    view.setInt32(8, (key[2] ?? 0) * 2, true);
    view.setInt32(12, (key[3] ?? 0) * 2, true);
    view.setBigUint64(16, BigInt(SUB_CHUNK.offset), true);
    view.setInt32(24, SUB_CHUNK.length, true);
    view.setInt32(28, SUB_CHUNK.pointCount, true);
    return bytes;
  }

  it('counts the registry live, and a page expansion moves both numbers', async () => {
    const { page, key } = rootWithPagePointer();
    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch: fixtureFetch([
        { offset: 0, bytes: HEAD },
        { offset: 375, bytes: VLRS },
        { offset: 81_114_146, bytes: page },
        { offset: SUB_PAGE_OFFSET, bytes: subPage(key) },
      ]).fetch,
    });

    try {
      const before = provider.stats();
      // The root page's own entries are already registered — `fromUrl` built
      // the tileset from them — and nothing has expanded a sub-page.
      expect(before.registryEntries).toBeGreaterThan(0);
      expect(before.hierarchyPagesExpanded).toBe(0);

      // Drive the hierarchy tile the way a traversal would: same tokenBase,
      // the `h/` shape `buildTileset` emits for a page pointer.
      const rootResource = (provider.tileset.root as unknown as { _contentResource: Resource })
        ._contentResource;
      const pageResource = rootResource.clone();
      pageResource.url = `${rootResource.url.slice(0, -'n/0-0-0-0'.length)}h/${key.join('-')}`;
      const pageBytes = await pageResource.fetchArrayBuffer();
      expect(pageBytes?.byteLength).toBe(ENTRY_BYTES);

      const codec = (
        provider.tileset as unknown as {
          _runtimeContentCodec: {
            createContent: (...args: unknown[]) => Promise<unknown>;
          };
        }
      )._runtimeContentCodec;
      // A stubbed tileset, as `tests/cesium-codec.test.ts` uses: handing the
      // real one would have Cesium build the sub-tree for real, which needs a
      // parent tile with a `computedTransform` and tests Cesium rather than
      // the two numbers this block is about. The registry mutation happens
      // before `Tileset3DTileContent.fromJson` is ever called.
      const tile = { hasRenderableContent: true, hasTilesetContent: false };
      await codec.createContent({ loadTileset: vi.fn() }, tile, pageResource, pageBytes);
      expect(tile.hasTilesetContent).toBe(true);

      const after = provider.stats();
      expect(after.hierarchyPagesExpanded).toBe(1);
      // The sub-page's own node joined the registry the root page's entries
      // are in — one map, mutated by the codec, read live here.
      expect(after.registryEntries).toBeGreaterThan(before.registryEntries);
    } finally {
      provider.destroy();
    }
  });
});

describe('fromUrl and the caller signal', () => {
  it('lets the caller abort the reads fromUrl makes', async () => {
    const controller = new AbortController();
    controller.abort();
    const { spawn, ports } = fakeSpawner();

    await expect(
      COPCTilesetProvider.fromUrl(FILE_URL, {
        spawnWorker: spawn,
        fetch: autzenFetch().fetch,
        signal: controller.signal,
      }),
    ).rejects.toThrow();

    // The Worker started ahead of those reads goes with them.
    expect(ports.map((port) => port.terminated)).toEqual([true]);
  });

  it('loads normally when no signal is given', async () => {
    // Without this the assertion above would pass on a `fromUrl` that always
    // rejected.
    const provider = await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch: autzenFetch().fetch,
    });
    provider.destroy();
  });
});

describe('vertical unit', () => {
  // Both spies call through, as in the geoidHeight block below.
  const unitsHandedOn = async (options: { fetch: typeof globalThis.fetch; crs?: string }) => {
    const createPool = vi.spyOn(poolModule, 'createWorkerPool');
    const createTransform = vi.spyOn(crsWorkerModule, 'createTransformFromDefinition');
    try {
      await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, ...options });
      return {
        worker: createPool.mock.calls[0]?.[0]?.metresPerVerticalUnit,
        mainThread: createTransform.mock.calls[0]?.[2],
      };
    } finally {
      createPool.mockRestore();
      createTransform.mockRestore();
    }
  };

  // Autzen: international feet across, US survey feet up. One realm scaling
  // heights by the other's unit would put points outside their own tiles'
  // bounding volumes.
  it('hands the unit of the file\'s vertical system to both realms', async () => {
    expect(await unitsHandedOn({ fetch: autzenFetch().fetch })).toEqual({
      worker: 0.304800609601219,
      mainThread: 0.304800609601219,
    });
  });

  // `crs` replaces the horizontal system. What the file says about its
  // heights still stands.
  it('keeps the file\'s vertical unit when crs is passed', async () => {
    expect(await unitsHandedOn({ fetch: autzenFetch().fetch, crs: OREGON })).toEqual({
      worker: 0.304800609601219,
      mainThread: 0.304800609601219,
    });
  });

  it('hands on none when the file declares no vertical system', async () => {
    // Autzen's own horizontal system, without the compound around it.
    const wkt = resolveCrsDefinition(await autzenWkt());

    expect(await unitsHandedOn({ fetch: autzenFetchWithWkt(wkt).fetch })).toEqual({
      worker: undefined,
      mainThread: undefined,
    });
  });
});

describe('geoidHeight', () => {
  it('hands the same geoid height to both realms', async () => {
    // Neither spy below takes `.mockImplementation`, so both call through:
    // `fromUrl` needs the real pool and the real transform (bounding volumes
    // and the root geometric error both come from the latter), and a bare
    // mock would break the rest of the load. `crsWorkerModule` is a namespace
    // import of the same module `provider.ts` imports
    // `createTransformFromDefinition` from, so this spy intercepts that exact
    // call site.
    const createPool = vi.spyOn(poolModule, 'createWorkerPool');
    const createTransform = vi.spyOn(crsWorkerModule, 'createTransformFromDefinition');
    const { fetch } = autzenFetch();

    await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch,
      geoidHeight: -23.333,
    });

    // The Worker's half.
    expect(createPool.mock.calls[0]?.[0]?.geoidHeight).toBe(-23.333);
    // The main thread's half: `createTransformFromDefinition(definition,
    // options.geoidHeight)` at provider.ts, the one function both
    // `regionForKey` and `measureRootGeometricError` read their transform
    // from. Without this assertion a mutation dropping the second argument
    // there would pass every test in this file.
    expect(createTransform.mock.calls[0]?.[1]).toBe(-23.333);
    createPool.mockRestore();
    createTransform.mockRestore();
  });

  // Decision 6's stance, applied to the vertical: a file that says its heights
  // are geoid-referenced and a caller who said nothing is a mismatch worth
  // naming — but not worth refusing, since the caller may not know N.
  it('warns when the file declares a vertical system and no height was given', async () => {
    const { fetch } = autzenFetch();

    await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = String(warnSpy.mock.calls[0]?.[0]);
    // The message is API: it names the code it found and the call to paste.
    expect(message).toContain('EPSG:6360');
    expect(message).toContain('geoidHeight');
  });

  // 0 is the documented escape hatch for a file whose declared vertical
  // system is already ellipsoidal (the warning's own text says so) — a
  // falsy-but-given value that a `geoidHeight !== undefined` guard has to
  // tell apart from "not given", unlike a bare `if (geoidHeight)` check.
  it.each([-23.333, 0])('stays quiet when the caller gave a height (%s)', async (geoidHeight) => {
    const { fetch } = autzenFetch();

    await COPCTilesetProvider.fromUrl(FILE_URL, { spawnWorker, fetch, geoidHeight });

    expect(warnSpy).not.toHaveBeenCalled();
  });

  // A file with no vertical system has said nothing about its heights, so
  // there is nothing to correct and nothing to warn about.
  it('stays quiet when the file declares no vertical system', async () => {
    // Autzen's own horizontal system, without the compound around it.
    const wkt = resolveCrsDefinition(await autzenWkt());

    await COPCTilesetProvider.fromUrl(FILE_URL, {
      spawnWorker,
      fetch: autzenFetchWithWkt(wkt).fetch,
    });

    expect(warnSpy).not.toHaveBeenCalled();
  });
});
