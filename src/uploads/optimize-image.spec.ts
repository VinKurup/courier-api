import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { optimizeImage } from './optimize-image.js';

// Noise doesn't compress, so a big noisy image stands in for a phone photo.
async function noisyImage(width: number, height: number, format: 'jpeg' | 'png'): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  return format === 'jpeg' ? img.jpeg({ quality: 95 }).toBuffer() : img.png().toBuffer();
}

describe('optimizeImage', () => {
  it('downscales a large JPEG to 1920px and keeps it a JPEG', async () => {
    const input = await noisyImage(4000, 3000, 'jpeg');
    const out = await optimizeImage(input, 'image/jpeg');
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1440);
    expect(out.length).toBeLessThan(input.length);
  });

  it('downscales a large PNG and keeps it a PNG', async () => {
    const input = await noisyImage(3000, 1000, 'png');
    const out = await optimizeImage(input, 'image/png');
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(1920);
  });

  it('passes GIF and SVG through untouched', async () => {
    const buf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(await optimizeImage(buf, 'image/svg+xml')).toBe(buf);
    expect(await optimizeImage(buf, 'image/gif')).toBe(buf);
  });

  it('returns the original buffer when it cannot decode', async () => {
    const junk = Buffer.from([1, 2, 3, 4]);
    expect(await optimizeImage(junk, 'image/jpeg')).toBe(junk);
  });
});
