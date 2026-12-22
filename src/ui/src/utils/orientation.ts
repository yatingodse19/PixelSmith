/**
 * Turn RGBA pixels upright according to an EXIF orientation value (1-8).
 * Orientations 5-8 swap width and height. Unknown values leave the pixels as they are.
 */
export function orientPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
  orientation: number
): { pixels: Uint8Array; width: number; height: number } {
  const lastX = width - 1;
  const lastY = height - 1;
  // Where source pixel (0,0) lands, then how far each source step moves in the output
  const layouts: Record<number, [origin: number, stepX: number, stepY: number]> = {
    2: [lastX, -1, width],
    3: [lastY * width + lastX, -1, -width],
    4: [lastY * width, 1, -width],
    5: [0, height, 1],
    6: [lastY, height, -1],
    7: [lastX * height + lastY, -height, -1],
    8: [lastX * height, -height, 1],
  };
  const layout = layouts[orientation];
  if (!layout) return { pixels: rgba, width, height };

  const [origin, stepX, stepY] = layout;
  // Moving whole pixels as 32-bit values is much faster than copying each channel
  const aligned = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const source = new Uint32Array(aligned.buffer, aligned.byteOffset, width * height);
  const target = new Uint32Array(width * height);

  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0, to = origin + y * stepY; x < width; x++, i++, to += stepX) {
      target[to] = source[i];
    }
  }

  const swapped = orientation >= 5;
  return {
    pixels: new Uint8Array(target.buffer),
    width: swapped ? height : width,
    height: swapped ? width : height,
  };
}
