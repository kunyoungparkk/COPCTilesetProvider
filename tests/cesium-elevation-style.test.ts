import { Cartesian3, Color } from 'cesium';
import type { Cesium3DTileStyle } from 'cesium';
import { describe, expect, it } from 'vitest';
import { elevationStyleIfColourless } from '../src/cesium-runtime/elevation-style.js';
import { NO_COLOUR, tileAtHeights } from './pnts-tile.js';

/**
 * The colour the style gives a point at `height`, evaluated the way Cesium
 * evaluates a style on the CPU. A point cloud runs the same expression in its
 * shader instead; `getColorShaderFunction` below covers that it compiles.
 */
function colourAt(style: Cesium3DTileStyle, height: number): Color {
  const position = Cartesian3.fromDegrees(-123.0688, 44.0562, height);
  const feature = {
    getPropertyInherited: (name: string) => (name === 'POSITION_ABSOLUTE' ? position : undefined),
  };
  const colour = style.color?.evaluateColor(feature as never, new Color());
  if (colour === undefined) throw new Error('the style has no colour');
  return colour;
}

const BLUE = Color.fromHsl(0.66, 0.9, 0.5);
const RED = Color.fromHsl(0, 0.9, 0.5);

function expectColour(actual: Color, expected: Color): void {
  expect(
    actual.equalsEpsilon(expected, 0.02),
    `${actual.toCssColorString()} is not ${expected.toCssColorString()}`,
  ).toBe(true);
}

describe('elevationStyleIfColourless', () => {
  const HEIGHTS = [100, 110, 120, 130, 140, 150];

  it('gives no style to a tile that carries colour', () => {
    const colours = NO_COLOUR(HEIGHTS.length);
    // One coloured point is a coloured file: the rest are its uncoloured gaps.
    colours[3] = [0, 0, 256];

    expect(elevationStyleIfColourless(tileAtHeights(HEIGHTS, colours))).toBeUndefined();
  });

  it('colours a tile whose colour is all zeros by height, blue at the bottom and red at the top', () => {
    const style = elevationStyleIfColourless(tileAtHeights(HEIGHTS, NO_COLOUR(HEIGHTS.length)));
    if (style === undefined) throw new Error('expected a style');

    expectColour(colourAt(style, 100), BLUE);
    expectColour(colourAt(style, 150), RED);
    expectColour(colourAt(style, 125), Color.fromHsl(0.33, 0.9, 0.5));
  });

  it('colours a tile whose point format has no colour at all', () => {
    const style = elevationStyleIfColourless(tileAtHeights(HEIGHTS, undefined));
    if (style === undefined) throw new Error('expected a style');

    expectColour(colourAt(style, 100), BLUE);
    expectColour(colourAt(style, 150), RED);
  });

  it('holds the ends of the ramp past its range', () => {
    const style = elevationStyleIfColourless(tileAtHeights(HEIGHTS, undefined));
    if (style === undefined) throw new Error('expected a style');

    expectColour(colourAt(style, 20), BLUE);
    expectColour(colourAt(style, 900), RED);
  });

  it('spans the heights most points have, not the two furthest', () => {
    // 300 points of terrain between 100 m and 150 m, a bird at 2,000 m and a
    // multipath return at -500 m. A ramp from -500 to 2,000 would spend 2% of
    // its colours on the terrain and draw it in one shade.
    const terrain = Array.from({ length: 300 }, (_, i) => 100 + (50 * i) / 299);
    const style = elevationStyleIfColourless(tileAtHeights([2000, ...terrain, -500], undefined));
    if (style === undefined) throw new Error('expected a style');

    expectColour(colourAt(style, 100), BLUE);
    expectColour(colourAt(style, 150), RED);
    expectColour(colourAt(style, 125), Color.fromHsl(0.33, 0.9, 0.5));
  });

  it('spreads the ramp over at least a metre', () => {
    // One point, so the tile's own range is zero. Dividing by it would put
    // every other height at one end of the ramp or the other.
    const style = elevationStyleIfColourless(tileAtHeights([120], undefined));
    if (style === undefined) throw new Error('expected a style');

    expectColour(colourAt(style, 120.5), Color.fromHsl(0.33, 0.9, 0.5));
  });

  it('compiles into a point cloud shader', () => {
    const style = elevationStyleIfColourless(tileAtHeights(HEIGHTS, undefined));
    if (style === undefined) throw new Error('expected a style');

    // What the point cloud pipeline asks a style for
    // (`PointCloudStylingPipelineStage.js`); absent from Cesium's typings. An
    // expression the shader translation cannot express throws here or
    // returns `undefined`, and the tile would render unstyled.
    const compilable = style as unknown as {
      getColorShaderFunction(signature: string, substitutions: object, state: object): string | undefined;
    };
    const shader = compilable.getColorShaderFunction('getColor()', {}, {});
    expect(shader).toContain('czm_HSLToRGB');
    expect(shader).toContain('length(');
  });
});
