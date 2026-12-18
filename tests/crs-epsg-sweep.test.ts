import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveCrsDefinition } from '../src/crs/resolve.js';
import { createTransformFromDefinition } from '../src/crs/transform.js';
import { CrsDefinitionRequiredError } from '../src/errors/index.js';

/**
 * Decision 6 end to end over every EPSG system PROJ can answer for, as a file
 * would carry it: its WKT1, one point in its area of use, and where PROJ
 * places that point (`fixtures/epsg-sweep.py`).
 *
 * The rule's promise is that an accepted file is never silently misplaced.
 * What decides that lives partly outside this repository: proj4 reads each
 * WKT, and how it reads one can change between versions inside our
 * dependency range, for systems no hand-picked test names. Only the full set
 * catches that, so the full set runs here.
 */

interface SweepSystem {
  readonly code: number;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly lon: number;
  readonly lat: number;
  readonly wkt: string;
}

const { systems } = JSON.parse(
  readFileSync(new URL('../fixtures/epsg-sweep.json', import.meta.url), 'utf8'),
) as { systems: readonly SweepSystem[] };

// The tolerance `NULL_SHIFT_DATUMS` documents. The largest gap the rule
// admits is 1.347 m (EPSG:6103, a NAD83(CSRS) system, where EPSG publishes a
// zero transformation alongside the non-zero one PROJ prefers).
const TOLERANCE_M = 1.35;

// How many systems the rule accepts with the proj4 the lockfile pins (2.23.0).
// More is fine — every accepted system is checked against PROJ below. Fewer
// means proj4 stopped reading WKT it used to, and files that opened now fail.
const ACCEPTED_AT_LEAST = 3154;

/** Metres between two nearby WGS 84 positions — exact enough to tell 1.35 m from a misplacement. */
function metresBetween(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const radius = 6378137;
  const toRadians = Math.PI / 180;
  let dLon = lon1 - lon2;
  if (dLon > 180) dLon -= 360;
  if (dLon < -180) dLon += 360;
  const east = dLon * toRadians * radius * Math.cos(lat2 * toRadians);
  const north = (lat1 - lat2) * toRadians * radius;
  return Math.hypot(east, north);
}

describe('every EPSG projected and geographic 2D system, from its own WKT', () => {
  const accepted: { system: SweepSystem; definition: string }[] = [];
  const unnamed: string[] = [];
  for (const system of systems) {
    try {
      accepted.push({ system, definition: resolveCrsDefinition(system.wkt) });
    } catch (error) {
      if (!(error instanceof CrsDefinitionRequiredError) || error.epsgCode !== system.code) {
        unnamed.push(`EPSG:${system.code} ${system.name}: ${String(error)}`);
      }
    }
  }

  it('covers the systems the fixture was generated for', () => {
    // A truncated or regenerated-empty fixture would make the checks below
    // vacuous.
    expect(systems.length).toBe(5198);
  });

  it('lands every accepted system within 1.35 m of PROJ', () => {
    const misplaced: string[] = [];
    for (const { system, definition } of accepted) {
      const [lon, lat] = createTransformFromDefinition(definition).toWgs84(system.x, system.y, 0);
      const metres = metresBetween(lon, lat, system.lon, system.lat);
      if (!(metres <= TOLERANCE_M)) {
        misplaced.push(`EPSG:${system.code} ${system.name}: ${metres.toFixed(3)} m`);
      }
    }
    expect(misplaced).toEqual([]);
  });

  it('refuses every other system with a typed error that names its code', () => {
    // Decision 6: a refusal is API. A bare throw from proj4 would reach the
    // caller with no EPSG code and no `crs` to copy.
    expect(unnamed).toEqual([]);
  });

  it(`accepts at least the ${ACCEPTED_AT_LEAST} systems it accepted when last measured`, () => {
    expect(accepted.length).toBeGreaterThanOrEqual(ACCEPTED_AT_LEAST);
  });
});
