import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { orientPixels } from '../src/ui/src/utils/orientation.js';

const WIDTH = 3;
const HEIGHT = 2;
const PIXELS = Uint8Array.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (i % 4 === 3 ? 255 : i * 9));

describe('orientPixels', () => {
  // sharp's autorotate is the reference for what each orientation should look like
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('matches sharp for orientation %i', async (orientation) => {
    const tagged = await sharp(PIXELS, { raw: { width: WIDTH, height: HEIGHT, channels: 4 } })
      .withMetadata({ orientation })
      .png()
      .toBuffer();
    const expected = await sharp(tagged).rotate().raw().toBuffer({ resolveWithObject: true });

    const result = orientPixels(PIXELS, WIDTH, HEIGHT, orientation);
    expect([result.width, result.height]).toEqual([expected.info.width, expected.info.height]);
    expect([...result.pixels]).toEqual([...expected.data]);
  });

  it('handles pixels that are not 4-byte aligned', () => {
    const shifted = new Uint8Array(PIXELS.length + 1);
    shifted.set(PIXELS, 1);
    expect(orientPixels(shifted.subarray(1), WIDTH, HEIGHT, 6)).toEqual(
      orientPixels(PIXELS, WIDTH, HEIGHT, 6)
    );
  });
});
