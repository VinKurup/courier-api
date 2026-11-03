import sharp from 'sharp';

// Longest edge we serve. Wide enough for a full-bleed hero on a desktop
// display; phone camera originals (4000px+, 3-5 MB) shrink 10-20x.
const MAX_DIMENSION = 1920;

/**
 * Downscale + recompress a raster image, keeping its format (so the stored
 * object's extension and content-type still agree, and downstream consumers
 * like Shotstack get the same format they did before). GIF (may be animated)
 * and SVG (vector) pass through untouched.
 *
 * Never throws: a decode failure, or a result that isn't smaller, returns the
 * original buffer.
 */
export async function optimizeImage(buffer: Buffer, mimeType: string): Promise<Buffer> {
  try {
    const pipeline = sharp(buffer)
      .rotate() // bake in EXIF orientation; sharp drops metadata on output
      .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true });
    let out: Buffer;
    if (mimeType === 'image/jpeg') out = await pipeline.jpeg({ quality: 80, mozjpeg: true }).toBuffer();
    else if (mimeType === 'image/png') out = await pipeline.png({ compressionLevel: 9 }).toBuffer();
    else if (mimeType === 'image/webp') out = await pipeline.webp({ quality: 80 }).toBuffer();
    else return buffer;
    return out.length < buffer.length ? out : buffer;
  } catch {
    return buffer;
  }
}
