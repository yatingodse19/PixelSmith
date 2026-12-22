/**
 * WebAssembly-based client-side image processing
 *
 * This module provides 100% client-side image processing with no server uploads.
 * All processing happens in the browser using WebAssembly for near-native performance.
 *
 * Libraries used:
 * - Photon: Resize, crop, and image manipulation
 * - @jsquash/webp: Lossy WebP compression with quality control
 * - @jsquash/jpeg: MozJPEG encoder with progressive JPEG support
 * - heic2any: HEIC/HEIF conversion for iOS mobile compatibility
 *
 * Supported operations:
 * - Automatic rotation from the JPEG EXIF orientation
 * - Resize (width, height, contain modes)
 * - Crop (top, bottom, left, right edges)
 * - Format conversion (JPEG, PNG, WebP with quality control)
 * - Quality/compression settings
 * - Progressive JPEG encoding
 * - EXIF stripping by default, with optional preservation for JPEG to JPEG
 * - HEIC/HEIF to JPEG conversion (for iOS mobile gallery images)
 *
 * Note: AVIF format is not supported yet, will fall back to WebP.
 */

import initPhoton, {
  PhotonImage,
  resize,
  crop,
  SamplingFilter,
} from '@silvia-odwyer/photon';
import { encode as encodeWebP } from '@jsquash/webp';
import { encode as encodeJPEG } from '@jsquash/jpeg';
import heic2any from 'heic2any';
import { preserveExif, readOrientation, type ExifStatus } from './exif';
import { orientPixels } from './orientation';

// WASM initialization state
let wasmInitialized = false;
let wasmInitPromise: Promise<void> | null = null;

/**
 * Initialize the Photon WASM module
 * This must be called before any image processing operations
 */
async function ensureWasmInitialized(): Promise<void> {
  if (wasmInitialized) {
    return;
  }

  if (wasmInitPromise) {
    // Already initializing, wait for it
    return wasmInitPromise;
  }

  wasmInitPromise = (async () => {
    try {
      console.log('[WASM] Initializing Photon WebAssembly module...');
      await initPhoton();
      wasmInitialized = true;
      console.log('[WASM] Photon initialized successfully');
    } catch (error) {
      console.error('[WASM] Failed to initialize Photon. Details:', error);
      if (error instanceof Error) {
        console.error('[WASM] Error message:', error.message);
        console.error('[WASM] Error stack:', error.stack);
      }
      wasmInitPromise = null; // Allow retry
      throw new Error(`Failed to initialize WebAssembly module: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  })();

  return wasmInitPromise;
}

export interface ProcessingOptions {
  resize?: {
    mode: 'width' | 'height' | 'contain' | 'none';
    width?: number;
    height?: number;
    noUpscale?: boolean;
  };
  crop?: {
    top?: number;
    bottom?: number;
    left?: number;
    right?: number;
    mode?: 'pixels' | 'percent'; // Crop mode: pixels or percentage
  };
  format?: 'jpg' | 'png' | 'webp' | 'avif' | 'auto'; // 'auto' preserves original format
  quality?: number;
  progressive?: boolean; // Progressive JPEG encoding
  stripMetadata?: boolean; // Metadata is stripped unless this is explicitly false
}

export interface ProcessingResult {
  success: boolean;
  filename: string;
  url?: string;
  size?: number;
  exifStatus?: ExifStatus; // Only set when the user asked to keep metadata
  error?: string;
}

/**
 * Check if a file is HEIC/HEIF format
 */
function isHeicFile(file: File): boolean {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return (
    name.endsWith('.heic') ||
    name.endsWith('.heif') ||
    type === 'image/heic' ||
    type === 'image/heif'
  );
}

/**
 * Convert HEIC file to JPEG for processing
 * Mobile devices (especially iOS) often use HEIC format
 */
async function convertHeicToJpeg(file: File): Promise<File> {
  console.log(`[WASM] Converting HEIC file: ${file.name}`);
  try {
    const blob = await heic2any({
      blob: file,
      toType: 'image/jpeg',
      quality: 0.95,
    });

    // heic2any can return a single blob or array of blobs
    const resultBlob = Array.isArray(blob) ? blob[0] : blob;

    // Create a new File with the converted content
    const newName = file.name.replace(/\.heic$/i, '.jpg').replace(/\.heif$/i, '.jpg');
    const convertedFile = new File([resultBlob], newName, { type: 'image/jpeg' });

    console.log(`[WASM] HEIC converted successfully: ${newName} (${(convertedFile.size / 1024).toFixed(1)} KB)`);
    return convertedFile;
  } catch (error) {
    console.error('[WASM] HEIC conversion failed:', error);
    throw new Error(`Failed to convert HEIC image: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Turn an image upright. Photon ignores EXIF orientation, and the output usually
 * has no EXIF to tell viewers to rotate it, so the pixels have to be rotated.
 */
function applyOrientation(img: PhotonImage, orientation: number): PhotonImage {
  if (orientation === 1) return img;

  console.log(`[WASM] Rotating image upright (EXIF orientation ${orientation})`);
  const upright = orientPixels(img.get_raw_pixels(), img.get_width(), img.get_height(), orientation);
  img.free();
  return new PhotonImage(upright.pixels, upright.width, upright.height);
}

/**
 * Load an image file into a PhotonImage
 * Handles HEIC conversion for mobile compatibility
 */
async function loadImage(file: File): Promise<{ img: PhotonImage; convertedFile: File }> {
  let processFile = file;

  // Convert HEIC to JPEG first (common on iOS devices)
  if (isHeicFile(file)) {
    processFile = await convertHeicToJpeg(file);
  }

  try {
    const arrayBuffer = await processFile.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    const img = applyOrientation(PhotonImage.new_from_byteslice(uint8Array), readOrientation(uint8Array));
    return { img, convertedFile: processFile };
  } catch (error) {
    // Provide more helpful error message for unsupported formats
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    if (errorMessage.includes('unreachable') || errorMessage.includes('RuntimeError')) {
      throw new Error(`Unsupported image format. Please use JPEG, PNG, or WebP. (${file.name})`);
    }
    throw error;
  }
}

/**
 * Apply crop operations to an image
 */
function applyCrop(
  img: PhotonImage,
  cropOptions: { top?: number; bottom?: number; left?: number; right?: number; mode?: 'pixels' | 'percent' }
): PhotonImage {
  let currentImg = img;
  let width = currentImg.get_width();
  let height = currentImg.get_height();
  const isPercent = cropOptions.mode === 'percent';

  console.log(`[WASM] Applying crop (mode: ${cropOptions.mode || 'pixels'}) to ${width}x${height} image`);

  // Convert percentage to pixels based on actual image dimensions
  const getPixelValue = (value: number, dimension: number): number => {
    if (isPercent) {
      const pixels = Math.round((value / 100) * dimension);
      console.log(`[WASM] Converting ${value}% to ${pixels}px (dimension: ${dimension}px)`);
      return pixels;
    }
    return value;
  };

  // Apply crops sequentially
  if (cropOptions.top && cropOptions.top > 0) {
    const cropTopPx = getPixelValue(cropOptions.top, height);
    const cropTop = Math.min(cropTopPx, height - 1);
    console.log(`[WASM] Cropping ${cropTop}px from top`);
    currentImg = crop(currentImg, 0, cropTop, width, height);
    height = currentImg.get_height();
  }

  if (cropOptions.bottom && cropOptions.bottom > 0) {
    width = currentImg.get_width();
    height = currentImg.get_height();
    const cropBottomPx = getPixelValue(cropOptions.bottom, height);
    const newHeight = Math.max(1, height - cropBottomPx);
    console.log(`[WASM] Cropping ${cropBottomPx}px from bottom (new height: ${newHeight}px)`);
    currentImg = crop(currentImg, 0, 0, width, newHeight);
    height = currentImg.get_height();
  }

  if (cropOptions.left && cropOptions.left > 0) {
    width = currentImg.get_width();
    height = currentImg.get_height();
    const cropLeftPx = getPixelValue(cropOptions.left, width);
    const cropLeft = Math.min(cropLeftPx, width - 1);
    console.log(`[WASM] Cropping ${cropLeft}px from left`);
    currentImg = crop(currentImg, cropLeft, 0, width, height);
    width = currentImg.get_width();
  }

  if (cropOptions.right && cropOptions.right > 0) {
    width = currentImg.get_width();
    height = currentImg.get_height();
    const cropRightPx = getPixelValue(cropOptions.right, width);
    const newWidth = Math.max(1, width - cropRightPx);
    console.log(`[WASM] Cropping ${cropRightPx}px from right (new width: ${newWidth}px)`);
    currentImg = crop(currentImg, 0, 0, newWidth, height);
  }

  return currentImg;
}

/**
 * Apply resize operation to an image
 */
function applyResize(
  img: PhotonImage,
  resizeOptions: { mode: string; width?: number; height?: number; noUpscale?: boolean }
): PhotonImage {
  if (resizeOptions.mode === 'none') {
    return img;
  }

  const currentWidth = img.get_width();
  const currentHeight = img.get_height();
  let targetWidth = currentWidth;
  let targetHeight = currentHeight;

  switch (resizeOptions.mode) {
    case 'width':
      if (resizeOptions.width) {
        if (resizeOptions.noUpscale && resizeOptions.width > currentWidth) {
          return img;
        }
        targetWidth = resizeOptions.width;
        targetHeight = Math.round((currentHeight / currentWidth) * targetWidth);
      }
      break;

    case 'height':
      if (resizeOptions.height) {
        if (resizeOptions.noUpscale && resizeOptions.height > currentHeight) {
          return img;
        }
        targetHeight = resizeOptions.height;
        targetWidth = Math.round((currentWidth / currentHeight) * targetHeight);
      }
      break;

    case 'contain':
      if (resizeOptions.width && resizeOptions.height) {
        const widthRatio = resizeOptions.width / currentWidth;
        const heightRatio = resizeOptions.height / currentHeight;
        const ratio = Math.min(widthRatio, heightRatio);

        if (resizeOptions.noUpscale && ratio > 1) {
          return img;
        }

        targetWidth = Math.round(currentWidth * ratio);
        targetHeight = Math.round(currentHeight * ratio);
      }
      break;
  }

  // Use Lanczos3 for best quality (same as Sharp default)
  return resize(img, targetWidth, targetHeight, SamplingFilter.Lanczos3);
}

/**
 * Convert PhotonImage to ImageData
 * Helper function for @jsquash encoders
 */
function photonToImageData(img: PhotonImage): ImageData {
  const width = img.get_width();
  const height = img.get_height();
  const rawPixels = img.get_raw_pixels();

  return new ImageData(
    new Uint8ClampedArray(rawPixels),
    width,
    height
  );
}

/**
 * Convert PhotonImage to output format
 *
 * Uses @jsquash libraries for better compression:
 * - @jsquash/jpeg: MozJPEG with progressive support and better compression
 * - @jsquash/webp: Lossy WebP with quality control
 * - Photon: PNG (lossless)
 */
async function getImageBytes(
  img: PhotonImage,
  format: string,
  quality: number,
  progressive: boolean = false
): Promise<Uint8Array> {
  switch (format) {
    case 'jpg':
    case 'jpeg': {
      // Use MozJPEG for better compression and progressive support
      const imageData = photonToImageData(img);

      console.log(`[WASM] Encoding JPEG with quality ${quality}${progressive ? ' (progressive)' : ''}`);
      const jpegArrayBuffer = await encodeJPEG(imageData, {
        quality,
        progressive
      });
      return new Uint8Array(jpegArrayBuffer);
    }

    case 'webp':
    case 'avif': {
      // Use @jsquash/webp for lossy compression with quality control
      if (format === 'avif') {
        console.warn('AVIF format not supported yet, using WebP with quality control instead');
      }

      const imageData = photonToImageData(img);

      // Encode with @jsquash/webp (supports quality 0-100)
      console.log(`[WASM] Encoding WebP with quality ${quality}`);
      const webpArrayBuffer = await encodeWebP(imageData, { quality });
      return new Uint8Array(webpArrayBuffer);
    }

    case 'png':
    default:
      // PNG is always lossless
      console.log('[WASM] Encoding PNG (lossless)');
      return img.get_bytes();
  }
}

/**
 * Detect format from file name
 */
function detectFormatFromFile(filename: string): 'jpg' | 'png' | 'webp' | 'avif' {
  const ext = filename.toLowerCase().split('.').pop() || 'jpg';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
  if (ext === 'png') return 'png';
  if (ext === 'webp') return 'webp';
  if (ext === 'avif') return 'avif';
  return 'jpg'; // Default fallback
}

/**
 * Get file extension for output format
 */
function getFileExtension(format: string): string {
  if (format === 'avif') return 'webp'; // AVIF fallback
  if (format === 'jpg') return 'jpg';
  if (format === 'jpeg') return 'jpg';
  return format;
}

/**
 * Get MIME type for output format
 */
function getMimeType(format: string): string {
  if (format === 'avif') return 'image/webp'; // AVIF fallback
  if (format === 'jpg' || format === 'jpeg') return 'image/jpeg';
  if (format === 'webp') return 'image/webp';
  return 'image/png';
}

/**
 * Process a single image file with WebAssembly
 */
export async function processImageWASM(
  file: File,
  options: ProcessingOptions
): Promise<ProcessingResult> {
  try {
    // Ensure WASM is initialized before processing
    await ensureWasmInitialized();

    console.log(`[WASM] Processing ${file.name} (${(file.size / 1024).toFixed(1)} KB)`);
    const startTime = performance.now();

    // Load image (handles HEIC conversion automatically)
    const { img: loadedImg, convertedFile } = await loadImage(file);
    let img = loadedImg;
    console.log(`[WASM] Loaded image: ${img.get_width()}x${img.get_height()}`);

    // Apply crop if specified
    if (options.crop) {
      img = applyCrop(img, options.crop);
      console.log(`[WASM] Cropped to: ${img.get_width()}x${img.get_height()}`);
    }

    // Apply resize if specified
    if (options.resize) {
      img = applyResize(img, options.resize);
      console.log(`[WASM] Resized to: ${img.get_width()}x${img.get_height()}`);
    }

    // Convert to output format (auto-detect if format is 'auto' or not specified)
    // Use convertedFile name for format detection (handles HEIC->JPEG conversion)
    let format = options.format || 'auto';
    if (format === 'auto') {
      format = detectFormatFromFile(convertedFile.name);
      console.log(`[WASM] Auto-detected format: ${format} from ${convertedFile.name}`);
    }
    const quality = options.quality || 80;
    const progressive = options.progressive || false;
    let outputBytes = await getImageBytes(img, format, quality, progressive);

    // Re-encoding drops all metadata, so keeping EXIF means copying it back in
    let exifStatus: ExifStatus | undefined;
    if (options.stripMetadata === false) {
      const originalBytes = new Uint8Array(await file.arrayBuffer());
      const preserved = preserveExif(originalBytes, outputBytes, img.get_width(), img.get_height());
      outputBytes = preserved.bytes;
      exifStatus = preserved.status;
      console.log(`[WASM] EXIF metadata: ${exifStatus}`);
    }

    // Create blob and URL
    const mimeType = getMimeType(format);
    const blob = new Blob([outputBytes], { type: mimeType });
    const url = URL.createObjectURL(blob);

    // Generate output filename
    const baseName = file.name.replace(/\.[^/.]+$/, '');
    const ext = getFileExtension(format);
    const filename = `${baseName}_processed.${ext}`;

    const endTime = performance.now();
    const processingTime = (endTime - startTime).toFixed(0);
    console.log(`[WASM] Processed in ${processingTime}ms, output: ${(blob.size / 1024).toFixed(1)} KB`);

    // Free memory
    img.free();

    return {
      success: true,
      filename,
      url,
      size: blob.size,
      exifStatus,
    };
  } catch (error) {
    console.error(`[WASM] Error processing ${file.name}:`, error);
    return {
      success: false,
      filename: file.name,
      error: error instanceof Error ? error.message : 'Processing failed',
    };
  }
}

/**
 * Process multiple images in parallel with concurrency control
 */
export async function processBatchWASM(
  files: File[],
  options: ProcessingOptions,
  concurrency: number = 4,
  onProgress?: (current: number, total: number) => void
): Promise<ProcessingResult[]> {
  // Ensure WASM is initialized before batch processing
  await ensureWasmInitialized();

  const results: ProcessingResult[] = [];
  const total = files.length;
  let completed = 0;

  console.log(`[WASM] Starting batch processing: ${total} images, concurrency: ${concurrency}`);
  const batchStartTime = performance.now();

  // Report initial progress
  if (onProgress) {
    onProgress(0, total);
  }

  // Process images with concurrency control, reporting progress after each image
  const processWithProgress = async (file: File): Promise<ProcessingResult> => {
    const result = await processImageWASM(file, options);
    completed++;
    if (onProgress) {
      onProgress(completed, total);
    }
    return result;
  };

  // Process in batches with concurrency limit
  for (let i = 0; i < files.length; i += concurrency) {
    const batch = files.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(file => processWithProgress(file))
    );
    results.push(...batchResults);
  }

  const batchEndTime = performance.now();
  const totalTime = ((batchEndTime - batchStartTime) / 1000).toFixed(2);
  const avgTime = ((batchEndTime - batchStartTime) / total).toFixed(0);
  console.log(`[WASM] Batch completed in ${totalTime}s (avg ${avgTime}ms per image)`);

  return results;
}
