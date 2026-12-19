import { describe, expect, it } from 'vitest';
import { autzenWkt } from './autzen-wkt.js';
import {
  KGD2002_CENTRAL_BELT,
  KOREAN_1985_MODIFIED_CENTRAL_BELT,
  VN2000_UTM_48N,
  WGS84_EASE_GRID_2_GLOBAL,
  WGS84_GEOGRAPHIC,
} from './epsg-wkt.js';
import { resolveCrsDefinition } from '../src/crs/index.js';
import { createTransformFromDefinition } from '../src/crs/transform.js';
import { NULL_SHIFT_DATUMS } from '../src/crs/null-shift-datums.js';
import {
  CopcTilesetError,
  CrsCodeNotFoundError,
  CrsDefinitionRequiredError,
} from '../src/errors/index.js';
import { metresBetween } from './metres-between.js';

describe('resolveCrsDefinition against the real file', () => {
  it("answers with the file's horizontal system and nothing else", async () => {
    const definition = resolveCrsDefinition(await autzenWkt());

    // The whole compound makes proj4 throw, so only the PROJCS node may come
    // back — and it has to be the whole node, or proj4 reads a different
    // system. A string, so it can be posted to the Worker Decision 3 puts the
    // transform in.
    expect(definition.startsWith('PROJCS["NAD83 / Oregon GIC Lambert (ft)",')).toBe(true);
    expect(definition.endsWith('AUTHORITY["EPSG","2992"]]')).toBe(true);
    expect(definition).not.toContain('VERT_CS');
    expect(definition).not.toContain('COMPD_CS');
  });
});

describe('resolveCrsDefinition on systems a writer stores', () => {
  it('answers a geographic file with its GEOGCS', () => {
    expect(resolveCrsDefinition(WGS84_GEOGRAPHIC)).toBe(WGS84_GEOGRAPHIC);
  });

  it('answers a current Korean system without being told anything', () => {
    expect(resolveCrsDefinition(KGD2002_CENTRAL_BELT)).toBe(KGD2002_CENTRAL_BELT);
  });

  it('cuts the horizontal system out of a compound, whichever order it is in', () => {
    const vertical =
      'VERT_CS["EGM96 height",VERT_DATUM["EGM96 geoid",2005,AUTHORITY["EPSG","5171"]],' +
      'UNIT["metre",1],AUTHORITY["EPSG","5773"]]';

    expect(resolveCrsDefinition(`COMPD_CS["x",${KGD2002_CENTRAL_BELT},${vertical}]`)).toBe(
      KGD2002_CENTRAL_BELT,
    );
    expect(resolveCrsDefinition(`COMPD_CS["x",${vertical},${KGD2002_CENTRAL_BELT}]`)).toBe(
      KGD2002_CENTRAL_BELT,
    );
  });

  // Decision 6: no shift is a guess, and for Korean 1985 the guess is 379 m.
  it('refuses a datum EPSG publishes no zero shift for, naming the code and the fix', () => {
    const resolve = () => resolveCrsDefinition(KOREAN_1985_MODIFIED_CENTRAL_BELT);

    expect(resolve).toThrow(CrsDefinitionRequiredError);
    expect(resolve).toThrow(
      expect.objectContaining({ epsgCode: 5174, reason: 'datum-shift-unknown' }),
    );
    // Decision 6 promises the reader can select the indented line and run it.
    expect(resolve).toThrow("\n    COPCTilesetProvider.fromUrl(url, { crs: '");
    expect(resolve).toThrow('https://epsg.io/5174');
  });

  // The ellipsoid is not the test: VN-2000 is on WGS 84's own, and 225 m off.
  it('refuses an untrusted datum even on the WGS 84 ellipsoid', () => {
    expect(() => resolveCrsDefinition(VN2000_UTM_48N)).toThrow(
      expect.objectContaining({ epsgCode: 3405, reason: 'datum-shift-unknown' }),
    );
  });

  it('refuses a datum that carries no EPSG code at all', () => {
    const wkt = KGD2002_CENTRAL_BELT.replace(',AUTHORITY["EPSG","6737"]', '');

    expect(() => resolveCrsDefinition(wkt)).toThrow(
      expect.objectContaining({ epsgCode: 5186, reason: 'datum-shift-unknown' }),
    );
  });

  it("refuses a trusted datum whose WKT proj4 cannot read, rather than throwing proj4's own string", () => {
    expect(() => resolveCrsDefinition(WGS84_EASE_GRID_2_GLOBAL)).toThrow(
      expect.objectContaining({ epsgCode: 6933, reason: 'wkt-unreadable' }),
    );
  });
});

/**
 * The WKT records of two public files in the hobu-lidar bucket, as they store
 * them (read 2026-12-19): autzen.small.copc.laz, and nyc.copc.laz with its
 * projected system pulled out. Neither projected system names an EPSG code of
 * its own. Each datum does — 6152, NAD83(HARN), and 1116, NAD83(2011) — and
 * both are datums EPSG shifts to WGS 84 by zero.
 */
const AUTZEN_SMALL_WKT =
  'PROJCS["NAD_1983_HARN_Lambert_Conformal_Conic",GEOGCS["NAD83(HARN)",DATUM["NAD83_High_Accuracy_Reference_Network",SPHEROID["GRS 1980",6378137,298.257222101004,AUTHORITY["EPSG","7019"]],AUTHORITY["EPSG","6152"]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]]],PROJECTION["Lambert_Conformal_Conic_2SP"],PARAMETER["latitude_of_origin",41.75],PARAMETER["central_meridian",-120.5],PARAMETER["standard_parallel_1",43],PARAMETER["standard_parallel_2",45.5],PARAMETER["false_easting",1312335.95800525],PARAMETER["false_northing",0],UNIT["foot",0.3048,AUTHORITY["EPSG","9002"]],AXIS["Easting",EAST],AXIS["Northing",NORTH]]';
const NYC_PROJCS =
  'PROJCS["NAD83(2011) / UTM zone 18N",GEOGCS["NAD83(2011)",DATUM["NAD83_National_Spatial_Reference_System_2011",SPHEROID["GRS 1980",6378137,298.257222101004,AUTHORITY["EPSG","7019"]],AUTHORITY["EPSG","1116"]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",-75],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["metre",1,AUTHORITY["EPSG","9001"]],AXIS["Easting",EAST],AXIS["Northing",NORTH]]';
const NYC_WKT =
  'COMPD_CS["NAD83(2011) / UTM zone 18N + NAVD88 - Geoid12A (Meters)",' +
  NYC_PROJCS +
  ',VERT_CS["NAVD88 height",VERT_DATUM["North American Vertical Datum 1988",2005,AUTHORITY["EPSG","5103"]],UNIT["metre",1,AUTHORITY["EPSG","9001"]],AXIS["Up",UP],AUTHORITY["EPSG","5703"]]]';

describe('resolveCrsDefinition when the system names no code of its own', () => {
  // The points are each file's header centre, and where PROJ 9.8.1 puts it
  // from the systems the two descriptions are, EPSG:2994 and EPSG:6347.
  it.each([
    {
      file: 'autzen.small.copc.laz',
      wkt: AUTZEN_SMALL_WKT,
      horizontal: AUTZEN_SMALL_WKT,
      x: 637290.76,
      y: 851209.905,
      lon: -123.068764554,
      lat: 44.056255129,
    },
    {
      file: 'nyc.copc.laz',
      wkt: NYC_WKT,
      horizontal: NYC_PROJCS,
      x: 586076.225,
      y: 4506708.465,
      lon: -73.981030414,
      lat: 40.70679403,
    },
  ])('opens $file on its trusted datum, where PROJ puts it', ({ wkt, horizontal, x, y, lon, lat }) => {
    const definition = resolveCrsDefinition(wkt);

    // The projected node itself: the geographic one inside it would read an
    // easting as degrees, and the whole compound makes proj4 throw.
    expect(definition).toBe(horizontal);
    const [toLon, toLat] = createTransformFromDefinition(definition).toWgs84(x, y, 0);
    expect(metresBetween(toLon, toLat, lon, lat)).toBeLessThanOrEqual(1.35);
  });

  it('opens a geographic system that names no code of its own', () => {
    const wkt = WGS84_GEOGRAPHIC.replace(',AUTHORITY["EPSG","4326"]]', ']');

    expect(wkt).not.toContain('"4326"');
    expect(resolveCrsDefinition(wkt)).toBe(wkt);
  });

  // The datum is what decides, with a code or without one: Korean 1985 is
  // 379 m off unshifted whatever the file calls it. With no code to name, the
  // refusal is the error that offers the crs option and a re-written file.
  it('still refuses an untrusted datum, with no code to name', () => {
    const wkt = KOREAN_1985_MODIFIED_CENTRAL_BELT.replace(',AUTHORITY["EPSG","5174"]]', ']');

    expect(wkt).not.toContain('"5174"');
    expect(() => resolveCrsDefinition(wkt)).toThrow(CrsCodeNotFoundError);
  });

  it('refuses a trusted datum whose WKT proj4 cannot read, with no code to name', () => {
    const wkt = WGS84_EASE_GRID_2_GLOBAL.replace(',AUTHORITY["EPSG","6933"]]', ']');

    expect(wkt).not.toContain('"6933"');
    expect(() => resolveCrsDefinition(wkt)).toThrow(CrsCodeNotFoundError);
  });
});

describe('resolveCrsDefinition when nothing names the system', () => {
  it('rejects a file whose WKT names no system', () => {
    expect(() => resolveCrsDefinition('PROJCS["x",UNIT["foot",0.3048]]')).toThrow(
      expect.objectContaining({ code: 'crs-code-not-found' }),
    );
  });
});

describe('NULL_SHIFT_DATUMS', () => {
  // A few members pinned by name, so a regenerated table that lost one of the
  // datums most files are on fails here rather than in a caller's error.
  it('holds WGS 84, NAD83 and its 2011 realization, ETRS89, KGD2002 and JGD2011', () => {
    for (const datum of [6326, 6269, 1116, 6258, 6737, 1128]) {
      expect(NULL_SHIFT_DATUMS.has(datum)).toBe(true);
    }
  });

  it('leaves out the datums measured far from WGS 84 with no shift applied', () => {
    // Korean 1985, VN-2000, DHDN, Amersfoort, OSGB 1936.
    for (const datum of [6162, 6756, 6314, 6289, 6277]) {
      expect(NULL_SHIFT_DATUMS.has(datum)).toBe(false);
    }
  });
});

describe('CrsDefinitionRequiredError', () => {
  it('is a library error with its code, the EPSG code, and the reason', () => {
    const error = new CrsDefinitionRequiredError(5174, 'wkt-unreadable');

    // Callers branch on the base type, so it is contract, not inheritance detail.
    expect(error).toBeInstanceOf(CopcTilesetError);
    expect(error.name).toBe('CrsDefinitionRequiredError');
    expect(error.code).toBe('crs-definition-required');
    expect(error.epsgCode).toBe(5174);
    expect(error.reason).toBe('wkt-unreadable');
    expect(error.message).toContain("{ crs: '");
    expect(error.message).toContain('epsg.io/5174');
  });
});

describe('CrsCodeNotFoundError', () => {
  it('offers both fixes: the crs option, or a re-written file', () => {
    const error = new CrsCodeNotFoundError();

    expect(error).toBeInstanceOf(CopcTilesetError);
    expect(error.name).toBe('CrsCodeNotFoundError');
    expect(error.code).toBe('crs-code-not-found');
    expect(error.message).toContain("{ crs: '");
    expect(error.message).toContain('pdal translate');
  });
});
