import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveCrsDefinition } from '../src/crs/index.js';
// The Worker's entry point, imported here the way the Worker will import it.
import { createTransformFromDefinition } from '../src/crs/worker.js';
import type { CrsTransform } from '../src/crs/worker.js';
import { fitEcef } from '../src/worker/ecef-fit.js';
import type { EcefFit, FileBox } from '../src/worker/ecef-fit.js';

// Autzen's own system (EPSG:2992), in international feet.
const OREGON = '+proj=lcc +lat_0=41.75 +lon_0=-120.5 +lat_1=43 +lat_2=45.5 ' +
  '+x_0=399999.9999984 +y_0=0 +datum=NAD83 +units=ft +no_defs';
const FOOT = 0.3048;
// The middle of Autzen's extent, in that system's feet.
const AUTZEN = { x: 637_290, y: 851_210 };

const TENTH_OF_A_MILLIMETRE = 1e-4;

/** A square chunk this many metres across, centred on Autzen, 300 to 1,800 ft up. */
function chunkAcross(metres: number): FileBox {
  const half = metres / FOOT / 2;
  return {
    minX: AUTZEN.x - half,
    maxX: AUTZEN.x + half,
    minY: AUTZEN.y - half,
    maxY: AUTZEN.y + half,
    minZ: 300,
    maxZ: 1800,
  };
}

/**
 * The furthest the fit lands from the transform, in metres, over a grid that
 * reaches the box's corners, edges and interior at three heights.
 */
function furthestFromTransform(
  transform: CrsTransform,
  fit: EcefFit,
  box: FileBox,
  steps: number,
): number {
  const placed = new Float64Array(3);
  let furthest = 0;
  for (let i = 0; i <= steps; i++) {
    for (let j = 0; j <= steps; j++) {
      for (let k = 0; k <= 2; k++) {
        const x = box.minX + ((box.maxX - box.minX) * i) / steps;
        const y = box.minY + ((box.maxY - box.minY) * j) / steps;
        const z = box.minZ + ((box.maxZ - box.minZ) * k) / 2;
        const exact = transform.toEcef(x, y, z);
        fit(x, y, z, placed, 0);
        const metres = Math.hypot(
          exact[0] - (placed[0] ?? NaN),
          exact[1] - (placed[1] ?? NaN),
          exact[2] - (placed[2] ?? NaN),
        );
        // Written so a NaN counts as the furthest there is.
        if (!(metres <= furthest)) furthest = metres;
      }
    }
  }
  return furthest;
}

describe('fitEcef', () => {
  const transform = createTransformFromDefinition(OREGON);

  it('places every position in a 500 m chunk within a micrometre of the transform', () => {
    const box = chunkAcross(500);
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a 500 m chunk');
    expect(furthestFromTransform(transform, fit, box, 20)).toBeLessThan(1e-6);
  });

  it('places every position in a 4 km chunk within a tenth of a millimetre', () => {
    const box = chunkAcross(4000);
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a 4 km chunk');
    expect(furthestFromTransform(transform, fit, box, 20)).toBeLessThan(TENTH_OF_A_MILLIMETRE);
  });

  it('writes each position where it is told to', () => {
    const box = chunkAcross(500);
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a 500 m chunk');
    const out = new Float64Array(9).fill(-1);
    fit(AUTZEN.x, AUTZEN.y, 1000, out, 3);
    const exact = transform.toEcef(AUTZEN.x, AUTZEN.y, 1000);
    expect([...out.subarray(0, 3)]).toEqual([-1, -1, -1]);
    expect(out[3]).toBeCloseTo(exact[0], 6);
    expect(out[4]).toBeCloseTo(exact[1], 6);
    expect(out[5]).toBeCloseTo(exact[2], 6);
    expect([...out.subarray(6, 9)]).toEqual([-1, -1, -1]);
  });

  it('declines a chunk too wide to hold to a tenth of a millimetre', () => {
    expect(fitEcef(transform, chunkAcross(30_000))).toBeUndefined();
  });

  it('holds a chunk that is a single point', () => {
    const box: FileBox = {
      minX: AUTZEN.x,
      maxX: AUTZEN.x,
      minY: AUTZEN.y,
      maxY: AUTZEN.y,
      minZ: 450,
      maxZ: 450,
    };
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a single point');
    expect(furthestFromTransform(transform, fit, box, 1)).toBeLessThan(1e-8);
  });

  it('holds a chunk with no width, such as one column of points', () => {
    const box: FileBox = { ...chunkAcross(500), minX: AUTZEN.x, maxX: AUTZEN.x };
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a chunk with no width');
    expect(furthestFromTransform(transform, fit, box, 20)).toBeLessThan(1e-6);
  });

  it('holds a chunk with no height', () => {
    const box: FileBox = { ...chunkAcross(500), minZ: 450, maxZ: 450 };
    const fit = fitEcef(transform, box);
    if (fit === undefined) throw new Error('no fit for a flat chunk');
    expect(furthestFromTransform(transform, fit, box, 20)).toBeLessThan(1e-6);
  });

  it('declines when the transform has no position for part of the chunk', () => {
    const box = chunkAcross(500);
    // A strip of the southern half that none of the 3 × 3 positions the fit
    // is drawn through falls in.
    const halfY = (box.maxY - box.minY) / 2;
    const partial: CrsTransform = {
      toWgs84: transform.toWgs84,
      toEcef: (x, y, z) =>
        y > box.minY + 0.1 * halfY && y < box.minY + 0.9 * halfY
          ? [NaN, NaN, NaN]
          : transform.toEcef(x, y, z),
    };
    expect(fitEcef(partial, box)).toBeUndefined();
  });

  it('judges a fit by where it strays furthest from the transform', () => {
    const box = chunkAcross(500);
    const centreX = (box.minX + box.maxX) / 2;
    const halfX = (box.maxX - box.minX) / 2;
    // A cubic across the chunk, which a quadratic through -1, 0 and 1 misses
    // by `size * (t³ - t)`: 0.385 of `size` at its worst, t = ±1/√3. Sized so
    // that the worst is just past a tenth of a millimetre while t = ±1/2,
    // say, is still inside it (0.375 of `size`).
    const size = 1.01 * TENTH_OF_A_MILLIMETRE / (2 / (3 * Math.sqrt(3)));
    const cubic: CrsTransform = {
      toWgs84: transform.toWgs84,
      toEcef: (x) => [size * ((x - centreX) / halfX) ** 3, 0, 0],
    };
    expect(fitEcef(cubic, box)).toBeUndefined();
  });

  it('declines a transform whose heights do not run in a straight line', () => {
    const box = chunkAcross(500);
    // Agrees with the real transform at the chunk's lowest and highest
    // heights and bows away from it in between.
    const bowed: CrsTransform = {
      toWgs84: transform.toWgs84,
      toEcef: (x, y, z) =>
        transform.toEcef(x, y, z + 0.001 * (z - box.minZ) * (z - box.maxZ)),
    };
    expect(fitEcef(bowed, box)).toBeUndefined();
  });
});

describe('fitEcef over every EPSG system a file opens with', () => {
  interface SweepSystem {
    readonly code: number;
    readonly name: string;
    readonly x: number;
    readonly y: number;
    readonly wkt: string;
  }
  const { systems } = JSON.parse(
    readFileSync(new URL('../fixtures/epsg-sweep.json', import.meta.url), 'utf8'),
  ) as { systems: readonly SweepSystem[] };

  /** The systems Decision 6 accepts from their own WKT, each with its transform. */
  const opened: { system: SweepSystem; transform: CrsTransform }[] = [];
  for (const system of systems) {
    let definition: string;
    try {
      definition = resolveCrsDefinition(system.wkt);
    } catch {
      continue;
    }
    opened.push({ system, transform: createTransformFromDefinition(definition) });
  }

  /** A chunk this many metres across around the system's own sample point, -50 to 3,000 units up. */
  function chunkAround(system: SweepSystem, transform: CrsTransform, metres: number): FileBox {
    // Metres per unit of each axis, measured, so that the same chunk size
    // is asked of systems in metres, feet and degrees alike.
    const step = 1e-3;
    const origin = transform.toEcef(system.x, system.y, 0);
    const east = transform.toEcef(system.x + step, system.y, 0);
    const north = transform.toEcef(system.x, system.y + step, 0);
    const metresPerX =
      Math.hypot(east[0] - origin[0], east[1] - origin[1], east[2] - origin[2]) / step;
    const metresPerY =
      Math.hypot(north[0] - origin[0], north[1] - origin[1], north[2] - origin[2]) / step;
    const halfX = metres / metresPerX / 2;
    const halfY = metres / metresPerY / 2;
    return {
      minX: system.x - halfX,
      maxX: system.x + halfX,
      minY: system.y - halfY,
      maxY: system.y + halfY,
      minZ: -50,
      maxZ: 3000,
    };
  }

  it('covers the systems the fixture was generated for', () => {
    // A truncated fixture would make the checks below vacuous.
    expect(opened.length).toBeGreaterThanOrEqual(3154);
  });

  it('fits a 1 km chunk in every one of them', () => {
    const declined: string[] = [];
    for (const { system, transform } of opened) {
      if (fitEcef(transform, chunkAround(system, transform, 1000)) === undefined) {
        declined.push(`EPSG:${system.code} ${system.name}`);
      }
    }
    expect(declined).toEqual([]);
  });

  it('never keeps a fit that is further than a tenth of a millimetre from the transform', () => {
    const misplaced: string[] = [];
    let kept = 0;
    let declined = 0;
    for (const metres of [1000, 5000, 20_000]) {
      for (const { system, transform } of opened) {
        const box = chunkAround(system, transform, metres);
        const fit = fitEcef(transform, box);
        if (fit === undefined) {
          declined++;
          continue;
        }
        kept++;
        const furthest = furthestFromTransform(transform, fit, box, 6);
        // The fit is judged at four positions, which a grid can out-reach by
        // a little: measured, by at most 0.1%.
        if (!(furthest <= TENTH_OF_A_MILLIMETRE * 1.01)) {
          misplaced.push(`EPSG:${system.code} ${system.name} at ${metres} m: ${furthest} m`);
        }
      }
    }
    expect(misplaced).toEqual([]);
    // Both outcomes have to occur for the check above to have judged the
    // rule that separates them.
    expect(kept).toBeGreaterThan(opened.length);
    expect(declined).toBeGreaterThan(opened.length / 2);
  });
});
