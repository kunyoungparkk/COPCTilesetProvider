import type { CrsTransform } from '../crs/worker.js';

/** The extent of one chunk's points, in the file's own coordinates. */
export interface FileBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

/**
 * Writes the ECEF position of the file coordinates `x`, `y`, `z` into `out`
 * at `at`, `at + 1` and `at + 2`.
 */
export type EcefFit = (x: number, y: number, z: number, out: Float64Array, at: number) => void;

/**
 * How far a fit may land from the transform, in metres, and still be used
 * (OVERVIEW §7).
 */
const TOLERANCE_METRES = 1e-4;

/**
 * Where a quadratic drawn through a curve at -1, 0 and 1 strays furthest from
 * it, to leading order: what is left over is a multiple of t³ − t, whose
 * peaks are at ±1/√3.
 */
const FURTHEST_FROM_SAMPLES = 1 / Math.sqrt(3);

/**
 * Replaces the three values a curve takes at -1, 0 and 1 — at `first`,
 * `first + stride` and `first + 2 * stride` — with the constant, linear and
 * squared coefficients of the quadratic through them.
 */
function toQuadratic(values: Float64Array, first: number, stride: number): void {
  const below = values[first] ?? 0;
  const middle = values[first + stride] ?? 0;
  const above = values[first + 2 * stride] ?? 0;
  values[first] = middle;
  values[first + stride] = (above - below) / 2;
  values[first + 2 * stride] = (above + below) / 2 - middle;
}

/** One over an extent, and zero for no extent: an axis the chunk does not span drops out of the fit. */
function perUnit(extent: number): number {
  return extent > 0 ? 1 / extent : 0;
}

/**
 * Stands in for `transform.toEcef` across one chunk: a polynomial that lands
 * within a tenth of a millimetre of it everywhere in `box`, or `undefined`
 * where no such polynomial was found and the caller has to ask the transform
 * for each point.
 *
 * Why: the projection is most of what placing a point costs. Measured on
 * 1.23 M points of Autzen (41 chunks, Node 24, proj4 2.23), the positions
 * stage takes 0.51 µs a point of the pipeline's 1.45, nearly all of it
 * proj4's `forward`. A chunk is small against the curvature of the Earth and
 * of any projection a survey is delivered in, so its points do not need the
 * projection itself, only what it does across those few hundred metres.
 *
 * The form: ECEF is an exact straight line in the file's `z` — a height
 * moves a point along the ellipsoid's normal, and the transform takes
 * longitude and latitude from `x` and `y` alone. So the fit is two surfaces,
 * the ECEF position at the chunk's lowest height and its change per unit of
 * height, each a quadratic in `x` times a quadratic in `y` drawn through the
 * transform's own answers on a 3 × 3 grid over the box. That is 18 calls to
 * the transform however many points the chunk holds.
 *
 * What it costs in accuracy grows with the cube of the chunk's width —
 * measured for Autzen's system, 0.06 µm at 500 m, 1.5 µm at 1.5 km, 56 µm at
 * 5 km — so the fit is checked before it is used: four more calls, at the
 * positions where a quadratic strays furthest from what it was drawn through
 * and halfway up, which also checks the straight line in `z` rather than
 * assuming it of every `CrsTransform`. Over the 3,154 EPSG systems Decision 6
 * opens (`tests/worker-ecef-fit.test.ts`), every 1 km chunk passes, all but
 * 11 of the 5 km ones, and one of the 10 km ones; no fit that passes is
 * further than the tolerance from the transform anywhere on a grid across
 * its box. Of Autzen's own 10.65 M points the furthest from the transform is
 * 1.2 µm away, in the root chunk.
 */
export function fitEcef(transform: CrsTransform, box: FileBox): EcefFit | undefined {
  const centreX = (box.minX + box.maxX) / 2;
  const centreY = (box.minY + box.maxY) / 2;
  const halfX = (box.maxX - box.minX) / 2;
  const halfY = (box.maxY - box.minY) / 2;
  const height = box.maxZ - box.minZ;

  // Two surfaces of three ECEF axes of 3 × 3 values: the surface, then the
  // axis, then the step in x, then the step in y. Filled with the
  // transform's answers first and turned into coefficients where they sit.
  const coefficients = new Float64Array(2 * 3 * 9);
  for (let surface = 0; surface < 2; surface++) {
    const z = surface === 0 ? box.minZ : box.maxZ;
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        const position = transform.toEcef(centreX + (i - 1) * halfX, centreY + (j - 1) * halfY, z);
        for (let axis = 0; axis < 3; axis++) {
          coefficients[(surface * 3 + axis) * 9 + i * 3 + j] = position[axis] ?? NaN;
        }
      }
    }
  }
  for (let block = 0; block < 6 * 9; block += 9) {
    // Along y within each step of x, then along x across what that left.
    for (let i = 0; i < 3; i++) toQuadratic(coefficients, block + i * 3, 1);
    for (let j = 0; j < 3; j++) toQuadratic(coefficients, block + j, 3);
  }
  // The second surface held positions at the highest height. What the fit
  // multiplies by a height is the change from the first, per unit of z.
  const perUnitHeight = perUnit(height);
  for (let n = 0; n < 27; n++) {
    coefficients[27 + n] = ((coefficients[27 + n] ?? 0) - (coefficients[n] ?? 0)) * perUnitHeight;
  }

  const perHalfX = perUnit(halfX);
  const perHalfY = perUnit(halfY);
  // Powers of the point's place in the box, in the coefficients' own order.
  // One scratch array for every call rather than one per point.
  const terms = new Float64Array(9);
  const fit: EcefFit = (x, y, z, out, at) => {
    const u = (x - centreX) * perHalfX;
    const v = (y - centreY) * perHalfY;
    const above = z - box.minZ;
    const vv = v * v;
    const uu = u * u;
    terms[0] = 1;
    terms[1] = v;
    terms[2] = vv;
    terms[3] = u;
    terms[4] = u * v;
    terms[5] = u * vv;
    terms[6] = uu;
    terms[7] = uu * v;
    terms[8] = uu * vv;
    for (let axis = 0; axis < 3; axis++) {
      const lowest = axis * 9;
      const rise = 27 + lowest;
      let sum = 0;
      for (let n = 0; n < 9; n++) {
        sum +=
          (terms[n] ?? 0) *
          ((coefficients[lowest + n] ?? 0) + above * (coefficients[rise + n] ?? 0));
      }
      out[at + axis] = sum;
    }
  };

  const placed = new Float64Array(3);
  const halfwayUp = box.minZ + height / 2;
  for (const alongX of [-FURTHEST_FROM_SAMPLES, FURTHEST_FROM_SAMPLES]) {
    for (const alongY of [-FURTHEST_FROM_SAMPLES, FURTHEST_FROM_SAMPLES]) {
      const x = centreX + alongX * halfX;
      const y = centreY + alongY * halfY;
      const exact = transform.toEcef(x, y, halfwayUp);
      fit(x, y, halfwayUp, placed, 0);
      const metres = Math.hypot(
        exact[0] - (placed[0] ?? NaN),
        exact[1] - (placed[1] ?? NaN),
        exact[2] - (placed[2] ?? NaN),
      );
      // Written so that a position the transform could not give, a NaN,
      // declines the fit as well.
      if (!(metres <= TOLERANCE_METRES)) {
        return undefined;
      }
    }
  }
  return fit;
}
