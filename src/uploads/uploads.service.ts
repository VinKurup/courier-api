import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { StorageService } from 'src/storage/storage.service';

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/svg+xml',
]);
// Supabase bucket already in use for brand logos. Storefront images live under
// a separate path prefix so the two namespaces don't collide.
const BUCKET = 'assets';

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
};

@Injectable()
export class UploadsService {
  constructor(private readonly storage: StorageService) {}

  /**
   * Upload a buffer (e.g. a multer-parsed file) to the storefront image bucket
   * scoped to an org. Returns the public URL.
   */
  async uploadBuffer(orgId: string, buffer: Buffer, mimeType: string): Promise<string> {
    if (buffer.length > MAX_BYTES) {
      throw new BadRequestException('Image must be under 5 MB');
    }
    if (!ALLOWED_MIMES.has(mimeType)) {
      throw new BadRequestException('Image must be JPEG, PNG, WebP, GIF, or SVG');
    }
    const ext = MIME_TO_EXT[mimeType] ?? 'bin';
    const fileName = `storefront/${orgId}/${randomUUID()}.${ext}`;
    return this.storage.upload(BUCKET, fileName, buffer, mimeType);
  }

  /**
   * Server-side fetch of a remote image URL → push to our bucket → return
   * canonical URL. Used by the agent's UploadImageFromUrl tool and by the
   * site-ingestion pipeline (W4) so storefronts never reference third-party CDNs.
   */
  async uploadFromUrl(orgId: string, sourceUrl: string): Promise<string> {
    let parsed: URL;
    try {
      parsed = new URL(sourceUrl);
    } catch {
      throw new BadRequestException('Invalid URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new BadRequestException('URL must be http(s)');
    }

    let res: Response;
    try {
      // 8s timeout — restaurant marketing sites should respond fast or be skipped.
      res = await fetch(sourceUrl, { signal: AbortSignal.timeout(8000) });
    } catch (err) {
      throw new BadRequestException(`Failed to fetch ${sourceUrl}: ${(err as Error).message}`);
    }
    if (!res.ok) {
      throw new BadRequestException(`Source returned ${res.status}`);
    }
    const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIMES.has(mimeType)) {
      throw new BadRequestException(`Unsupported content-type: ${mimeType || '(none)'}`);
    }
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength > MAX_BYTES) {
      throw new BadRequestException('Image must be under 5 MB');
    }
    return this.uploadBuffer(orgId, Buffer.from(arrayBuf), mimeType);
  }
}
