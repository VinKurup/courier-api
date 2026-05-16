import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { CrawlerService } from 'src/storefronts/ingestion/crawler.service';
import {
  MenuExtractorService,
  type ExtractedMenu,
  type MenuExtractionInput,
} from './menu-extractor.service';

// Fetched-and-base64ed sources are passed inline to the LLM. Cap so we don't
// blow up an OpenRouter request body. 20 MB matches typical PDF menus.
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

interface ProposedCategory {
  name: string;
  sortOrder: number;
  items: Array<{ name: string; description?: string; priceInCents?: number }>;
}

@Injectable()
export class MenuIngestionService {
  private readonly logger = new Logger(MenuIngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crawler: CrawlerService,
    private readonly extractor: MenuExtractorService,
  ) {}

  /**
   * Start a menu ingestion job. Creates the row, kicks off the crawl/extract
   * in the background, and returns the job immediately so the MCP caller can
   * poll via getJob. The LLM extraction can take 30-180s on dense menus,
   * well beyond MCP request timeouts (~30s).
   */
  async ingestFromUrl(orgId: string, restaurantId: string, url: string) {
    return this.start(orgId, restaurantId, 'url', url, async () => {
      const pages = await this.crawler.crawl(url);
      if (pages.length === 0) throw new Error('No pages could be crawled');
      return this.extractor.extract({ kind: 'text', pages });
    });
  }

  async ingestFromPdf(orgId: string, restaurantId: string, pdfUrl: string) {
    return this.start(orgId, restaurantId, 'pdf', pdfUrl, async () => {
      const dataUrl = await fetchAsDataUrl(pdfUrl, 'application/pdf', MAX_PDF_BYTES);
      return this.extractor.extract({ kind: 'pdf', dataUrl });
    });
  }

  async ingestFromImage(orgId: string, restaurantId: string, imageUrl: string) {
    return this.start(orgId, restaurantId, 'image', imageUrl, async () => {
      const dataUrl = await fetchAsDataUrl(imageUrl, null, MAX_IMAGE_BYTES);
      return this.extractor.extract({ kind: 'image', dataUrl });
    });
  }

  /**
   * Returns the state of a menu ingestion job. With `waitForCompletion: true`,
   * blocks server-side, polling the row every ~750ms until the job reaches a
   * terminal state (`ready` / `failed` / `applied`) or `maxWaitMs` elapses.
   * Org isolation is checked on every iteration.
   */
  async getJob(
    orgId: string,
    jobId: string,
    opts: { waitForCompletion?: boolean; maxWaitMs?: number } = {},
  ) {
    const waitForCompletion = opts.waitForCompletion ?? false;
    const maxWaitMs = opts.maxWaitMs ?? 25_000;
    const pollIntervalMs = 750;
    const deadline = Date.now() + maxWaitMs;

    while (true) {
      const job = await this.prisma.menuIngestionJob.findUnique({ where: { id: jobId } });
      if (!job) throw new Error('Job not found');
      if (job.organizationId !== orgId) throw new Error('Job belongs to another org');

      if (!waitForCompletion) return job;
      if (job.status === 'ready' || job.status === 'failed' || job.status === 'applied') {
        return job;
      }
      if (Date.now() >= deadline) return job;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  /**
   * Apply a ready draft. Creates MenuCategory rows for any categories that
   * don't already exist (matched by name, case-insensitive) and MenuItem rows
   * for every proposed item, linked to the appropriate category. Auto-commits
   * per user request — menu data is easy to revise.
   */
  async apply(orgId: string, jobId: string) {
    const job = await this.prisma.menuIngestionJob.findUnique({ where: { id: jobId } });
    if (!job) throw new Error('Job not found');
    if (job.organizationId !== orgId) throw new Error('Job belongs to another org');
    if (job.status !== 'ready') throw new Error(`Job is ${job.status}, not ready to apply`);

    const proposed = job.proposedCategories as ProposedCategory[] | null;
    if (!proposed || proposed.length === 0) throw new Error('Job has no proposed categories');

    // Pull existing categories so we can dedupe by name. Existing items are
    // not touched — applying twice will create duplicates, which is the user's
    // problem to clean up (and easier to spot than silent merges).
    const existing = await this.prisma.menuCategory.findMany({
      where: { restaurantId: job.restaurantId },
      select: { id: true, name: true, sortOrder: true },
    });
    const byName = new Map(existing.map((c) => [c.name.trim().toLowerCase(), c]));
    let nextSort = existing.reduce((max, c) => Math.max(max, c.sortOrder), -1) + 1;

    let createdCategories = 0;
    let createdItems = 0;

    for (const cat of proposed) {
      const key = cat.name.trim().toLowerCase();
      let categoryId = byName.get(key)?.id;
      if (!categoryId) {
        const created = await this.prisma.menuCategory.create({
          data: {
            restaurantId: job.restaurantId,
            name: cat.name.trim(),
            sortOrder: nextSort++,
          },
        });
        categoryId = created.id;
        byName.set(key, { id: created.id, name: created.name, sortOrder: created.sortOrder });
        createdCategories++;
      }

      for (let i = 0; i < cat.items.length; i++) {
        const item = cat.items[i];
        await this.prisma.menuItem.create({
          data: {
            organizationId: orgId,
            name: item.name,
            description: item.description ?? null,
            // Items with no extracted price get $0 — the agent should follow
            // up to set prices. Setting null would force schema changes; 0 is
            // the conventional sentinel and surfaces obviously in the UI.
            priceInCents: item.priceInCents ?? 0,
            categories: {
              create: [{ categoryId, sortOrder: i }],
            },
          },
        });
        createdItems++;
      }
    }

    await this.prisma.menuIngestionJob.update({
      where: { id: jobId },
      data: { status: 'applied', appliedAt: new Date() },
    });

    return { createdCategories, createdItems };
  }

  // ─── Internal ─────────────────────────────────────────────────────────────

  private async start(
    orgId: string,
    restaurantId: string,
    sourceType: 'url' | 'pdf' | 'image',
    sourceRef: string,
    extractFn: () => Promise<ExtractedMenu>,
  ) {
    // Refuse early if the restaurant doesn't belong to the org — the MCP
    // layer also checks but defense in depth.
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId: orgId },
      select: { id: true },
    });
    if (!restaurant) throw new Error('Restaurant not found');

    const job = await this.prisma.menuIngestionJob.create({
      data: {
        organizationId: orgId,
        restaurantId,
        sourceType,
        sourceRef,
        status: 'extracting',
      },
    });

    // Fire-and-forget. runJob handles its own errors and writes 'failed' to
    // the job row on any throw, so no unhandled rejection escapes.
    void this.runJob(job.id, extractFn);

    return job;
  }

  private async runJob(jobId: string, extractFn: () => Promise<ExtractedMenu>): Promise<void> {
    try {
      const extracted = await extractFn();
      const proposed: ProposedCategory[] = extracted.categories.map((c, idx) => ({
        name: c.name,
        sortOrder: idx,
        items: c.items,
      }));
      await this.prisma.menuIngestionJob.update({
        where: { id: jobId },
        data: {
          status: 'ready',
          extracted: extracted as never,
          proposedCategories: proposed as never,
        },
      });
    } catch (err) {
      this.logger.warn(`MenuIngestion ${jobId} failed: ${(err as Error).message}`);
      await this.prisma.menuIngestionJob
        .update({
          where: { id: jobId },
          data: { status: 'failed', errorMessage: (err as Error).message },
        })
        .catch((e) => this.logger.error(`Failed to mark job ${jobId} as failed: ${(e as Error).message}`));
    }
  }
}

// Helper: fetch a URL → base64 data URI suitable for OpenRouter image_url or
// file content parts. `expectedMime` is enforced when set; otherwise we trust
// the server's content-type (image case — could be jpg/png/webp/etc).
async function fetchAsDataUrl(
  url: string,
  expectedMime: string | null,
  maxBytes: number,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid source URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Source URL must be http(s)');
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Source returned ${res.status}`);
  const mime = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (expectedMime && mime !== expectedMime) {
    throw new Error(`Expected ${expectedMime}, got ${mime || '(none)'}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`Source is ${(buf.length / 1024 / 1024).toFixed(1)} MB; max is ${maxBytes / 1024 / 1024} MB`);
  }
  return `data:${mime || 'application/octet-stream'};base64,${buf.toString('base64')}`;
}
