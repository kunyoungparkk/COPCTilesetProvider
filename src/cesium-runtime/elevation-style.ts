import { Cesium3DTileStyle, Ellipsoid } from 'cesium';
import { readPntsPoints } from '../worker/pnts.js';

/**
 * The share of a tile's points left below the ramp and above it. A ramp
 * between the lowest and highest point is set by whatever stray return the
 * file holds — a bird, a multipath echo underground — and spends its colours
 * on the empty air between that and the ground.
 */
const RAMP_TAIL = 0.01;

/**
 * The narrowest ramp, in metres. Over a tile whose points share one height,
 * dividing by the range would put every other height at one end or the other.
 */
const MINIMUM_RAMP_SPAN = 1;

/**
 * A height ramp for a file that carries no colour of its own, or `undefined`
 * when `pnts` holds any.
 *
 * "No colour" is either of two things, and both draw a file as a dark
 * silhouette: a point format without colour fields (LAS format 6), which
 * Cesium renders in a constant dark grey, and colour fields left at zero,
 * which render black. Of the 33 public files surveyed on 2026-11-09
 * (hobu-lidar), 12 are the first kind and 4 the second.
 *
 * The answer is for the whole file, so it has to come from a tile that
 * samples the whole file: the root. One coloured point there means the file
 * is coloured and its zeros are gaps.
 *
 * Height is not an attribute a style can read. It is computed in the shader
 * from `POSITION_ABSOLUTE`, the point's ECEF position, as the distance to the
 * ellipsoid along the line to the Earth's centre: `|P| · (1 − 1/|P/radii|)`.
 * That differs from height along the ellipsoid's normal by under 6 parts in a
 * million, and unlike a dot product with one "up" vector it holds at any
 * distance from the dataset's centre — a tangent plane is 49 m off at 25 km.
 * The shader works in float32, where an ECEF coordinate resolves about half
 * a metre, so the ramp moves in steps of that size: invisible over terrain
 * tens of metres high, bands over ground flatter than a few metres.
 *
 * The ramp's ends come from the tile's own points, `RAMP_TAIL` in from each
 * extreme, by the same formula in double precision.
 */
export function elevationStyleIfColourless(pnts: ArrayBuffer): Cesium3DTileStyle | undefined {
  const { rtcCenter, positions, rgb } = readPntsPoints(pnts);
  if (rgb?.some((value) => value !== 0)) return undefined;

  const { x: equatorial, z: polar } = Ellipsoid.WGS84.radii;
  const heights = new Float64Array(positions.length / 3);
  for (let i = 0; i < heights.length; i++) {
    const x = rtcCenter[0] + (positions[i * 3] ?? 0);
    const y = rtcCenter[1] + (positions[i * 3 + 1] ?? 0);
    const z = rtcCenter[2] + (positions[i * 3 + 2] ?? 0);
    heights[i] =
      Math.hypot(x, y, z) * (1 - 1 / Math.hypot(x / equatorial, y / equatorial, z / polar));
  }
  heights.sort();
  const last = heights.length - 1;
  const low = heights[Math.floor(last * RAMP_TAIL)] ?? 0;
  const high = heights[Math.ceil(last * (1 - RAMP_TAIL))] ?? low;
  const span = Math.max(high - low, MINIMUM_RAMP_SPAN);

  const position = '${POSITION_ABSOLUTE}';
  const height =
    `length(${position}) * (1.0 - 1.0 / length(${position} * ` +
    `vec3(${1 / equatorial}, ${1 / equatorial}, ${1 / polar})))`;
  // Hue 0.66 is blue and 0 is red, with green and yellow between them.
  return new Cesium3DTileStyle({
    color: `hsl(0.66 * (1.0 - clamp((${height} - ${low}) / ${span}, 0.0, 1.0)), 0.9, 0.5)`,
  });
}
