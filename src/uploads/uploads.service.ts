import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import probe from 'probe-image-size';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { StorageService } from 'src/storage/storage.service';
import { optimizeImage } from './optimize-image';

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_MENU_SOURCE_BYTES = 20 * 1024 * 1024; // 20 MB — PDFs can be larger.
const ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/svg+xml']);
const ALLOWED_MENU_SOURCE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const BUCKET = 'assets';

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
};

export interface UploadedImage {
  url: string;
  width?: number;
  height?: number;
  mimeType: string;
}

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(
    private readonly storage: StorageService,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * Upload a buffer (e.g. a multer-parsed file) to the storefront image bucket
   * scoped to an org. Probes the buffer for intrinsic width/height so the
   * renderer can lay images out by their natural aspect ratio.
   *
   * By default, also creates a `StorefrontAsset` row so the image shows up in
   * the operator's gallery and is reusable across menu + storefront chats.
   * Pass `skipAssetRow: true` from callers that manage their own asset rows
   * (the site-ingestion pipeline).
   */
  async uploadBuffer(
    orgId: string,
    buffer: Buffer,
    mimeType: string,
    opts: { skipAssetRow?: boolean; contextHint?: string } = {},
  ): Promise<UploadedImage> {
    if (buffer.length > MAX_BYTES) {
      throw new BadRequestException('Image must be under 5 MB');
    }
    if (!ALLOWED_MIMES.has(mimeType)) {
      throw new BadRequestException('Image must be JPEG, PNG, WebP, GIF, or SVG');
    }
    const ext = MIME_TO_EXT[mimeType] ?? 'bin';
    const fileName = `storefront/${orgId}/${randomUUID()}.${ext}`;
    // Shrink before storing: every storefront view downloads these, so the
    // stored size is what drives Supabase egress.
    buffer = await optimizeImage(buffer, mimeType);
    const dims = this.probeDimensions(buffer);
    const url = await this.storage.upload(BUCKET, fileName, buffer, mimeType);
    if (!opts.skipAssetRow) {
      await this.persistImageAsset(
        orgId,
        { url, width: dims?.width, height: dims?.height, mimeType },
        opts.contextHint ?? 'uploaded',
      );
    }
    return { url, width: dims?.width, height: dims?.height, mimeType };
  }

  /**
   * Upload a menu-source file (image or PDF) — used to bootstrap a menu via
   * the IngestMenuFrom* tools. Returns the public URL the agent passes back
   * to the ingestion service. Image menu sources are also persisted to the
   * gallery (PDFs are not — they're OCR inputs, not display assets).
   */
  async uploadMenuSource(orgId: string, buffer: Buffer, mimeType: string): Promise<string> {
    if (!ALLOWED_MENU_SOURCE_MIMES.has(mimeType)) {
      throw new BadRequestException('Menu source must be JPEG, PNG, WebP, or PDF');
    }
    if (buffer.length > MAX_MENU_SOURCE_BYTES) {
      throw new BadRequestException('Menu source must be under 20 MB');
    }
    const ext = MIME_TO_EXT[mimeType] ?? 'bin';
    const fileName = `menu-source/${orgId}/${randomUUID()}.${ext}`;
    const url = await this.storage.upload(BUCKET, fileName, buffer, mimeType);
    if (mimeType !== 'application/pdf') {
      const dims = this.probeDimensions(buffer);
      await this.persistImageAsset(orgId, { url, width: dims?.width, height: dims?.height, mimeType }, 'menu source');
    }
    return url;
  }

  /**
   * Server-side fetch of a remote image URL → push to our bucket → return
   * canonical URL + dimensions. Used by the agent's UploadImageFromUrl tool
   * and by the site-ingestion pipeline so storefronts never reference
   * third-party CDNs. The ingestion pipeline manages its own
   * `StorefrontAsset` rows; pass `skipAssetRow: true` to avoid duplicates.
   */
  async uploadFromUrl(
    orgId: string,
    sourceUrl: string,
    opts: { skipAssetRow?: boolean; contextHint?: string } = {},
  ): Promise<UploadedImage> {
    let parsed: URL;
    try {
      parsed = new URL(sourceUrl);
    } catch {
      throw new BadRequestException('Invalid URL');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new BadRequestException('URL must be http(s)');
    }

    // Already hosted in our own bucket (e.g. the agent re-hosting an image the
    // operator just attached). Re-hosting it would create a second storage
    // object AND a duplicate gallery row. Reuse the existing asset instead.
    if (this.storage.isOwnObjectUrl(sourceUrl)) {
      return this.reuseOwnImage(orgId, sourceUrl);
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
    return this.uploadBuffer(orgId, Buffer.from(arrayBuf), mimeType, {
      skipAssetRow: opts.skipAssetRow,
      contextHint: opts.contextHint,
    });
  }

  // The source URL already points at one of our own uploads. Recover its
  // dimensions from the existing gallery row when we have one; otherwise probe
  // it live. Either way we neither re-upload nor persist a new asset row, so
  // the image stays a single entry in the operator's library.
  private async reuseOwnImage(orgId: string, url: string): Promise<UploadedImage> {
    const existing = await this.prisma.storefrontAsset.findFirst({
      where: { organizationId: orgId, kind: 'IMAGE', payload: { path: ['url'], equals: url } },
    });
    if (existing) {
      const p = existing.payload as { url: string; width?: number; height?: number; mimeType?: string };
      return { url, width: p.width, height: p.height, mimeType: p.mimeType ?? 'image/jpeg' };
    }
    // Ours but not in the gallery (e.g. uploaded with skipAssetRow). Probe for
    // dimensions without creating a copy.
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    } catch (err) {
      throw new BadRequestException(`Failed to fetch ${url}: ${(err as Error).message}`);
    }
    if (!res.ok) throw new BadRequestException(`Source returned ${res.status}`);
    const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_MIMES.has(mimeType)) {
      throw new BadRequestException(`Unsupported content-type: ${mimeType || '(none)'}`);
    }
    const dims = this.probeDimensions(Buffer.from(await res.arrayBuffer()));
    return { url, width: dims?.width, height: dims?.height, mimeType };
  }

  // Insert a StorefrontAsset row so the operator can pick this image from the
  // gallery later. Best-effort: storage upload already succeeded, so don't
  // block the response on a DB blip.
  private async persistImageAsset(
    orgId: string,
    image: { url: string; width?: number; height?: number; mimeType: string },
    contextHint: string,
  ): Promise<void> {
    try {
      await this.prisma.storefrontAsset.create({
        data: {
          organizationId: orgId,
          kind: 'IMAGE',
          payload: {
            url: image.url,
            width: image.width,
            height: image.height,
            mimeType: image.mimeType,
          } as Prisma.InputJsonValue,
          contextHint,
        },
      });
    } catch (err) {
      this.logger.warn(`Failed to persist StorefrontAsset row for ${image.url}: ${(err as Error).message}`);
    }
  }

  // Probe the buffer for intrinsic dimensions. Never throws — a probe miss
  // (corrupt/exotic file) returns undefined and the upload proceeds without
  // dimensions; the renderer falls back to fixed-height layout.
  private probeDimensions(buffer: Buffer): { width: number; height: number } | undefined {
    try {
      const result = probe.sync(buffer);
      if (!result || !Number.isFinite(result.width) || !Number.isFinite(result.height)) {
        return undefined;
      }
      if (result.width <= 0 || result.height <= 0) return undefined;
      return { width: result.width, height: result.height };
    } catch (err) {
      this.logger.debug(`Image probe failed: ${(err as Error).message}`);
      return undefined;
    }
  }
}
