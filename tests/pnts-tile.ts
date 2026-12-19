import { Cartesian3 } from 'cesium';
import type { View } from 'copc';
import { encodePnts } from '../src/worker/pnts.js';

export type Rgb = readonly [number, number, number];

/**
 * A PNTS tile, built by the real encoder, of points at the given heights
 * above the WGS84 ellipsoid. `colours` is one LAS colour per point, or
 * `undefined` for a file whose point format has no colour fields (format 6).
 *
 * The points sit a few metres apart near Autzen, so the tile is shaped like
 * a real one: an ECEF origin near 6.4e6 m and small float32 offsets from it.
 */
export function tileAtHeights(heights: readonly number[], colours: readonly Rgb[] | undefined): ArrayBuffer {
  const ecef = heights.map((height, i) =>
    Cartesian3.fromDegrees(-123.0688 + i * 1e-5, 44.0562, height),
  );
  const origin = ecef[0];
  if (origin === undefined) throw new Error('a tile needs a point');
  const positions = new Float32Array(heights.length * 3);
  ecef.forEach((point, i) => {
    positions[i * 3] = point.x - origin.x;
    positions[i * 3 + 1] = point.y - origin.y;
    positions[i * 3 + 2] = point.z - origin.z;
  });

  const colourOf = (channel: 0 | 1 | 2) => (i: number) => colours?.[i]?.[channel] ?? 0;
  const getters: Record<string, (i: number) => number> = {
    Classification: () => 2,
    Intensity: () => 100,
    GpsTime: () => 0,
    ReturnNumber: () => 1,
    NumberOfReturns: () => 1,
    ...(colours && { Red: colourOf(0), Green: colourOf(1), Blue: colourOf(2) }),
  };
  const view: View = {
    pointCount: heights.length,
    dimensions: Object.fromEntries(
      Object.keys(getters).map((name) => [name, { type: 'unsigned', size: 2 } as const]),
    ),
    getter: (name: string) => {
      const getter = getters[name];
      if (getter === undefined) throw new Error(`No extractor for dimension: ${name}`);
      return getter;
    },
  };
  return encodePnts(view, { rtcCenter: [origin.x, origin.y, origin.z], positions });
}

/** A LAS colour of zero for each of `count` points: colour fields the writer never filled. */
export const NO_COLOUR = (count: number): Rgb[] => Array.from({ length: count }, () => [0, 0, 0] as const);
