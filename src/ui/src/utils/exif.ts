/**
 * JPEG EXIF preservation.
 *
 * The WASM decode/encode round trip only carries pixels, so keeping EXIF means
 * copying the APP1 segment from the original file into the encoded output.
 */

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"

const MARKER_APP0 = 0xe0;
const MARKER_APP1 = 0xe1;
const MARKER_SOS = 0xda;
const MARKER_EOI = 0xd9;

const TAG_IMAGE_WIDTH = 0x0100;
const TAG_IMAGE_HEIGHT = 0x0101;
const TAG_STRIP_OFFSETS = 0x0111;
const TAG_ORIENTATION = 0x0112;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_THUMBNAIL_OFFSET = 0x0201;
const TAG_THUMBNAIL_LENGTH = 0x0202;
const TAG_EXIF_IFD = 0x8769;
const TAG_PIXEL_WIDTH = 0xa002;
const TAG_PIXEL_HEIGHT = 0xa003;

const TYPE_SHORT = 3;
const TYPE_LONG = 4;
const TIFF_HEADER_SIZE = 8;
const IFD_ENTRY_SIZE = 12;

interface JpegSegment {
  marker: number;
  start: number; // Offset of the 0xFF marker byte
  dataStart: number; // First byte after the length field
  end: number;
}

interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  valueOffset: number; // Where the value itself lives, inline or not
}

interface Ifd {
  entries: IfdEntry[];
  start: number;
  nextPointerOffset: number;
}

export function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** List the header segments of a JPEG, stopping where image data begins. */
function readHeaderSegments(jpeg: Uint8Array): JpegSegment[] {
  const segments: JpegSegment[] = [];
  let pos = 2;

  while (pos + 4 <= jpeg.length && jpeg[pos] === 0xff) {
    const marker = jpeg[pos + 1];
    if (marker === 0xff) {
      pos++; // Fill byte
      continue;
    }
    if (marker === MARKER_SOS || marker === MARKER_EOI) break;

    const length = (jpeg[pos + 2] << 8) | jpeg[pos + 3];
    const end = pos + 2 + length;
    if (length < 2 || end > jpeg.length) break;

    segments.push({ marker, start: pos, dataStart: pos + 4, end });
    pos = end;
  }

  return segments;
}

/** Return a copy of the TIFF block holding a JPEG's EXIF data, or null if it has none. */
export function extractExif(jpeg: Uint8Array): Uint8Array | null {
  if (!isJpeg(jpeg)) return null;

  // XMP also uses APP1, so the header has to be checked too
  const segment = readHeaderSegments(jpeg).find(
    ({ marker, dataStart, end }) =>
      marker === MARKER_APP1 &&
      end - dataStart > EXIF_HEADER.length &&
      EXIF_HEADER.every((byte, i) => jpeg[dataStart + i] === byte)
  );

  return segment ? jpeg.slice(segment.dataStart + EXIF_HEADER.length, segment.end) : null;
}

function readIfd(view: DataView, start: number, littleEndian: boolean): Ifd {
  const count = view.getUint16(start, littleEndian);
  const entries: IfdEntry[] = [];

  for (let i = 0; i < count; i++) {
    const offset = start + 2 + i * IFD_ENTRY_SIZE;
    const type = view.getUint16(offset + 2, littleEndian);
    const valueCount = view.getUint32(offset + 4, littleEndian);
    const byteLength = valueCount * (type === TYPE_SHORT ? 2 : 4);
    entries.push({
      tag: view.getUint16(offset, littleEndian),
      type,
      count: valueCount,
      // Values over 4 bytes are stored elsewhere, with a pointer in the entry
      valueOffset: byteLength > 4 ? view.getUint32(offset + 8, littleEndian) : offset + 8,
    });
  }

  return { entries, start, nextPointerOffset: start + 2 + count * IFD_ENTRY_SIZE };
}

/** Read a SHORT or LONG tag. Other types are not needed here and read as empty. */
function readIntegers(view: DataView, ifd: Ifd, tag: number, littleEndian: boolean): number[] {
  const entry = ifd.entries.find((e) => e.tag === tag);
  if (!entry || (entry.type !== TYPE_SHORT && entry.type !== TYPE_LONG)) return [];

  const size = entry.type === TYPE_SHORT ? 2 : 4;
  if (entry.valueOffset + entry.count * size > view.byteLength) {
    throw new RangeError('EXIF value outside block');
  }
  return Array.from({ length: entry.count }, (_, i) =>
    size === 2
      ? view.getUint16(entry.valueOffset + i * size, littleEndian)
      : view.getUint32(entry.valueOffset + i * size, littleEndian)
  );
}

function updateInteger(
  view: DataView,
  ifd: Ifd,
  tag: number,
  value: number,
  littleEndian: boolean
): void {
  const entry = ifd.entries.find((e) => e.tag === tag);
  if (!entry || entry.count !== 1) return;
  if (entry.type === TYPE_SHORT) view.setUint16(entry.valueOffset, value, littleEndian);
  if (entry.type === TYPE_LONG) view.setUint32(entry.valueOffset, value, littleEndian);
}

/** Read the TIFF header and main IFD, or return null if this is not a TIFF block. */
function readMainIfd(view: DataView): { main: Ifd; littleEndian: boolean } | null {
  const byteOrder = view.getUint16(0);
  if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return null;
  const littleEndian = byteOrder === 0x4949;
  if (view.getUint16(2, littleEndian) !== 42) return null;
  return { main: readIfd(view, view.getUint32(4, littleEndian), littleEndian), littleEndian };
}

/** Return a JPEG's EXIF orientation (1-8), or 1 (upright) if it is missing or invalid. */
export function readOrientation(jpeg: Uint8Array): number {
  const exif = extractExif(jpeg);
  if (!exif) return 1;

  try {
    const view = new DataView(exif.buffer);
    const header = readMainIfd(view);
    if (!header) return 1;
    const [value] = readIntegers(view, header.main, TAG_ORIENTATION, header.littleEndian);
    return value >= 1 && value <= 8 ? value : 1;
  } catch (error) {
    if (error instanceof RangeError) return 1;
    throw error;
  }
}

/**
 * Adapt EXIF from the original to the processed image, or return null if it is malformed.
 *
 * The embedded thumbnail is erased because it still shows the original picture,
 * including anything the user cropped out. Orientation is reset because the pixels
 * were already turned upright on load; keeping it would make viewers rotate again.
 */
export function adaptExif(
  original: Uint8Array,
  width: number,
  height: number
): Uint8Array | null {
  const exif = original.slice();
  const view = new DataView(exif.buffer);
  let end = exif.length;

  try {
    const header = readMainIfd(view);
    if (!header) return null;
    const { main, littleEndian } = header;
    updateInteger(view, main, TAG_ORIENTATION, 1, littleEndian);
    updateInteger(view, main, TAG_IMAGE_WIDTH, width, littleEndian);
    updateInteger(view, main, TAG_IMAGE_HEIGHT, height, littleEndian);

    const [exifIfdOffset] = readIntegers(view, main, TAG_EXIF_IFD, littleEndian);
    if (exifIfdOffset) {
      const exifIfd = readIfd(view, exifIfdOffset, littleEndian);
      updateInteger(view, exifIfd, TAG_PIXEL_WIDTH, width, littleEndian);
      updateInteger(view, exifIfd, TAG_PIXEL_HEIGHT, height, littleEndian);
    }

    const thumbnailIfdOffset = view.getUint32(main.nextPointerOffset, littleEndian);
    if (thumbnailIfdOffset) {
      const thumbnail = readIfd(view, thumbnailIfdOffset, littleEndian);
      const pairs = [
        [TAG_THUMBNAIL_OFFSET, TAG_THUMBNAIL_LENGTH],
        [TAG_STRIP_OFFSETS, TAG_STRIP_BYTE_COUNTS],
      ];
      for (const [offsetTag, lengthTag] of pairs) {
        const offsets = readIntegers(view, thumbnail, offsetTag, littleEndian);
        const lengths = readIntegers(view, thumbnail, lengthTag, littleEndian);
        if (offsets.length !== lengths.length) return null;
        for (const [i, offset] of offsets.entries()) {
          if (offset < TIFF_HEADER_SIZE) return null;
          exif.fill(0, offset, offset + lengths[i]);
          // Thumbnails usually come last, so drop the bytes instead of shipping zeros
          if (offset + lengths[i] >= end) end = Math.min(end, offset);
        }
      }
      exif.fill(0, thumbnail.start, thumbnail.nextPointerOffset + 4);
      view.setUint32(main.nextPointerOffset, 0, littleEndian);
    }

    return exif.slice(0, end);
  } catch (error) {
    // DataView throws RangeError when a corrupt offset points outside the block
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/** Insert a TIFF block into a JPEG as its EXIF segment. */
export function insertExif(jpeg: Uint8Array, exif: Uint8Array): Uint8Array {
  const [first] = readHeaderSegments(jpeg);
  // JFIF requires its APP0 segment to come straight after the start marker
  const insertAt = first?.marker === MARKER_APP0 ? first.end : 2;

  const length = 2 + EXIF_HEADER.length + exif.length;
  if (length > 0xffff) throw new Error('EXIF data is too large for a JPEG segment');

  const segment = new Uint8Array(2 + length);
  segment.set([0xff, MARKER_APP1, length >> 8, length & 0xff, ...EXIF_HEADER]);
  segment.set(exif, 4 + EXIF_HEADER.length);

  const output = new Uint8Array(jpeg.length + segment.length);
  output.set(jpeg.subarray(0, insertAt));
  output.set(segment, insertAt);
  output.set(jpeg.subarray(insertAt), insertAt + segment.length);
  return output;
}

/**
 * What happened to the original's metadata when the user asked to keep it:
 * - kept: copied into the output
 * - none: the original had no EXIF
 * - unreadable: the original's EXIF is malformed, so it was dropped
 * - unsupported: only JPEG to JPEG can keep EXIF
 */
export type ExifStatus = 'kept' | 'none' | 'unreadable' | 'unsupported';

/** Copy EXIF from the original file into the encoded output where possible. */
export function preserveExif(
  original: Uint8Array,
  output: Uint8Array,
  width: number,
  height: number
): { bytes: Uint8Array; status: ExifStatus } {
  if (!isJpeg(original) || !isJpeg(output)) return { bytes: output, status: 'unsupported' };

  const source = extractExif(original);
  if (!source) return { bytes: output, status: 'none' };

  const exif = adaptExif(source, width, height);
  if (!exif) return { bytes: output, status: 'unreadable' };

  return { bytes: insertExif(output, exif), status: 'kept' };
}
