import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { extractExif, insertExif, preserveExif, readOrientation } from '../src/ui/src/utils/exif.js';

const THUMBNAIL = [0xff, 0xd8, 0xaa, 0xbb, 0xcc, 0xdd, 0xff, 0xd9];

/** EXIF with orientation 6, 4000x3000 dimensions and an embedded thumbnail. */
function buildExif(littleEndian: boolean, trailing: number[] = []): Uint8Array {
  const bytes = new Uint8Array(94 + THUMBNAIL.length + trailing.length);
  const view = new DataView(bytes.buffer);
  const u16 = (offset: number, value: number) => view.setUint16(offset, value, littleEndian);
  const u32 = (offset: number, value: number) => view.setUint32(offset, value, littleEndian);
  const entry = (offset: number, tag: number, type: number, value: number) => {
    u16(offset, tag);
    u16(offset + 2, type);
    u32(offset + 4, 1);
    if (type === 3) u16(offset + 8, value);
    else u32(offset + 8, value);
  };

  view.setUint16(0, littleEndian ? 0x4949 : 0x4d4d);
  u16(2, 42);
  u32(4, 8);
  u16(8, 2); // Main IFD
  entry(10, 0x0112, 3, 6);
  entry(22, 0x8769, 4, 38);
  u32(34, 64);
  u16(38, 2); // Exif IFD, ends at 64 without a next pointer
  entry(40, 0xa002, 4, 4000);
  entry(52, 0xa003, 3, 3000);
  u16(64, 2); // Thumbnail IFD
  entry(66, 0x0201, 4, 94);
  entry(78, 0x0202, 4, THUMBNAIL.length);
  bytes.set(THUMBNAIL, 94);
  bytes.set(trailing, 94 + THUMBNAIL.length);
  return bytes;
}

async function makeImage(format: 'jpeg' | 'png' | 'webp' = 'jpeg'): Promise<Uint8Array> {
  const image = sharp({ create: { width: 40, height: 20, channels: 3, background: '#c33' } });
  return new Uint8Array(await image.toFormat(format).toBuffer());
}

function contains(haystack: Uint8Array, needle: number[]): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle));
}

describe('readOrientation', () => {
  it.each([true, false])('reads the orientation tag (little endian: %s)', async (le) => {
    expect(readOrientation(insertExif(await makeImage(), buildExif(le)))).toBe(6);
  });

  it('falls back to upright when missing, invalid or malformed', async () => {
    const invalid = buildExif(true);
    new DataView(invalid.buffer).setUint16(18, 9, true);

    expect(readOrientation(await makeImage())).toBe(1);
    expect(readOrientation(await makeImage('png'))).toBe(1);
    expect(readOrientation(insertExif(await makeImage(), invalid))).toBe(1);
    expect(readOrientation(insertExif(await makeImage(), new Uint8Array(3)))).toBe(1);
  });
});

describe('preserveExif', () => {
  it.each([true, false])('keeps EXIF, updates dimensions and resets orientation (little endian: %s)', async (le) => {
    const original = insertExif(await makeImage(), buildExif(le));
    const { bytes, status } = preserveExif(original, await makeImage(), 40, 20);

    expect(status).toBe('kept');
    const metadata = await sharp(bytes).metadata();
    expect(metadata).toMatchObject({ width: 40, height: 20, orientation: 1 });

    const exif = extractExif(bytes)!;
    const view = new DataView(exif.buffer);
    expect(view.getUint32(48, le)).toBe(40);
    expect(view.getUint16(60, le)).toBe(20);
  });

  it('removes the thumbnail so cropped-out areas do not leak', async () => {
    const original = insertExif(await makeImage(), buildExif(true));
    expect(contains(original, THUMBNAIL)).toBe(true);

    const { bytes } = preserveExif(original, await makeImage(), 40, 20);
    expect(contains(bytes, THUMBNAIL)).toBe(false);
    expect(extractExif(bytes)).toHaveLength(94);
  });

  it('keeps data stored after the thumbnail', async () => {
    const original = insertExif(await makeImage(), buildExif(true, [1, 2, 3, 4]));
    const { bytes } = preserveExif(original, await makeImage(), 40, 20);
    expect(contains(bytes, THUMBNAIL)).toBe(false);
    expect([...extractExif(bytes)!.slice(-4)]).toEqual([1, 2, 3, 4]);
  });

  it('reads EXIF written by another library', async () => {
    const original = await sharp(await makeImage())
      .withExif({ IFD0: { Copyright: 'Test Photographer' } })
      .jpeg()
      .toBuffer();
    const { bytes, status } = preserveExif(new Uint8Array(original), await makeImage(), 40, 20);
    expect(status).toBe('kept');
    expect((await sharp(bytes).metadata()).exif!.includes('Test Photographer')).toBe(true);
  });

  it('reports when there is no EXIF', async () => {
    const output = await makeImage();
    expect(preserveExif(await makeImage(), output, 40, 20)).toEqual({ bytes: output, status: 'none' });
  });

  it('drops malformed EXIF without failing', async () => {
    const output = await makeImage();
    const badOffset = buildExif(true);
    new DataView(badOffset.buffer).setUint32(4, 0xffffff, true);

    for (const exif of [badOffset, new Uint8Array(3), new Uint8Array(40)]) {
      const original = insertExif(await makeImage(), exif);
      expect(preserveExif(original, output, 40, 20)).toEqual({ bytes: output, status: 'unreadable' });
    }
  });

  it('only supports JPEG to JPEG', async () => {
    const jpeg = insertExif(await makeImage(), buildExif(true));
    const webp = await makeImage('webp');
    expect(preserveExif(jpeg, webp, 40, 20)).toEqual({ bytes: webp, status: 'unsupported' });
    expect(preserveExif(await makeImage('png'), jpeg, 40, 20).status).toBe('unsupported');
  });
});
