import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveCrsDefinition } from '../src/crs/resolve.js';
import { createTransformFromDefinition } from '../src/crs/transform.js';
import { CrsCodeNotFoundError, CrsDefinitionRequiredError } from '../src/errors/index.js';
import { metresBetween } from './metres-between.js';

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

/** Each system whose definition lands its point further from PROJ's than the tolerance. */
function misplaced(opened: readonly { system: SweepSystem; definition: string }[]): string[] {
  const far: string[] = [];
  for (const { system, definition } of opened) {
    const [lon, lat] = createTransformFromDefinition(definition).toWgs84(system.x, system.y, 0);
    const metres = metresBetween(lon, lat, system.lon, system.lat);
    if (!(metres <= TOLERANCE_M)) {
      far.push(`EPSG:${system.code} ${system.name}: ${metres.toFixed(3)} m`);
    }
  }
  return far;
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
    expect(misplaced(accepted)).toEqual([]);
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

// The system's own code, the last node of every WKT the fixture holds.
const OWN_AUTHORITY = /,AUTHORITY\["EPSG","\d+"\]\]$/;

// How a file stores a system it knows by name but not by number: autzen.small
// and nyc in the public hobu-lidar bucket name no EPSG code for their projected
// systems, only for the datums beneath. The datum's code is what the rule
// trusts, so taking the system's own code away must change neither which
// systems open nor where they land.
describe('every EPSG projected and geographic 2D system, with its own code taken out', () => {
  const kept: string[] = [];
  const opened: { system: SweepSystem; definition: string }[] = [];
  const changed: string[] = [];
  const untyped: string[] = [];
  for (const system of systems) {
    const wkt = system.wkt.replace(OWN_AUTHORITY, ']');
    if (wkt === system.wkt) {
      kept.push(`EPSG:${system.code} ${system.name}`);
      continue;
    }

    let definition: string | undefined;
    try {
      definition = resolveCrsDefinition(wkt);
      opened.push({ system, definition });
    } catch (error) {
      // No code is left to name, so CrsDefinitionRequiredError cannot be the
      // refusal; the error that offers both fixes without one is.
      if (!(error instanceof CrsCodeNotFoundError)) {
        untyped.push(`EPSG:${system.code} ${system.name}: ${String(error)}`);
      }
    }
    if ((definition !== undefined) !== opens(system.wkt)) {
      changed.push(`EPSG:${system.code} ${system.name}`);
    }
  }

  it('takes the code out of every system', () => {
    expect(kept).toEqual([]);
  });

  it('opens exactly the systems that open with their code', () => {
    expect(changed).toEqual([]);
  });

  it('lands every one it opens within 1.35 m of PROJ', () => {
    expect(misplaced(opened)).toEqual([]);
  });

  it('refuses every other one with CrsCodeNotFoundError', () => {
    expect(untyped).toEqual([]);
  });
});

function opens(wkt: string): boolean {
  try {
    resolveCrsDefinition(wkt);
    return true;
  } catch {
    return false;
  }
}
