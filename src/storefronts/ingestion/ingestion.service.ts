import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { UploadsService } from 'src/uploads/uploads.service';
import { CrawlerService } from './crawler.service';
import { ExtractorService } from './extractor.service';
import { MapperService } from './mapper.service';

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploads: UploadsService,
    private readonly crawler: CrawlerService,
    private readonly extractor: ExtractorService,
    private readonly mapper: MapperService,
  ) {}

  /**
   * Start an ingestion job. Creates the IngestionJob row, kicks off the
   * crawl/extract/map work in the background, and returns the job row
   * immediately so the caller (MCP agent) can poll via getJob.
   *
   * Why async: the LLM extraction call can take 60-180s on content-heavy
   * sites, well beyond MCP request timeouts (~30s). The agent calls this,
   * gets a jobId back in <1s, then polls GetIngestionJob until the status
   * is 'ready' or 'failed'.
   */
  async start(organizationId: string, sourceUrl: string) {
    // Ingestion ports an existing site into an existing restaurant's storefront.
    // It does NOT create a Restaurant — refuse if the org has none.
    const restaurantCount = await this.prisma.restaurant.count({
      where: { organizationId },
    });
    if (restaurantCount === 0) {
      throw new Error(
        'This org has no restaurant yet. Set up a restaurant first (name, address, hours), then run ingestion to port the existing site design.',
      );
    }

    const job = await this.prisma.ingestionJob.create({
      data: { organizationId, sourceUrl, status: 'crawling' },
    });

    // Fire-and-forget. runJob handles its own errors and updates the job row
    // to 'failed' on any throw, so no unhandled rejection escapes.
    void this.runJob(job.id, organizationId, sourceUrl);

    return job;
  }

  /**
   * Returns the state of an ingestion job. With `waitForCompletion: true`
   * (the default for the MCP tool), this becomes a long-poll — the call
   * blocks server-side, checking job status every ~750ms, until the job
   * reaches a terminal state (`ready`/`failed`/`applied`) OR `maxWaitMs`
   * elapses, whichever comes first. This collapses 10-20 LLM-side polls
   * into a single round-trip for the agent.
   *
   * Org isolation is enforced on every check, not just the first one.
   */
  async getJob(
    organizationId: string,
    jobId: string,
    opts: { waitForCompletion?: boolean; maxWaitMs?: number } = {},
  ) {
    const waitForCompletion = opts.waitForCompletion ?? false;
    const maxWaitMs = opts.maxWaitMs ?? 25_000;
    const pollIntervalMs = 750;
    const deadline = Date.now() + maxWaitMs;

    while (true) {
      const job = await this.prisma.ingestionJob.findUnique({ where: { id: jobId } });
      if (!job) throw new Error('Job not found');
      if (job.organizationId !== organizationId) throw new Error('Job belongs to another org');

      if (!waitForCompletion) return job;
      if (job.status === 'ready' || job.status === 'failed' || job.status === 'applied') {
        return job;
      }
      if (Date.now() >= deadline) return job;
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }

  /**
   * The actual work — crawl → extract → re-host images → map → persist.
   * Runs outside the request lifecycle. All exceptions are caught and recorded
   * on the job row.
   */
  private async runJob(jobId: string, organizationId: string, sourceUrl: string): Promise<void> {
    try {
      const pages = await this.crawler.crawl(sourceUrl);
      if (pages.length === 0) throw new Error('No pages could be crawled');

      await this.prisma.ingestionJob.update({
        where: { id: jobId },
        data: { status: 'extracting' },
      });

      const extracted = await this.extractor.extract(pages);

      // Re-host every media URL so the storefront never references the source's
      // CDN. Per-image failures are non-fatal — we drop the broken entry.
      const rehostedMedia: typeof extracted.media = [];
      for (const m of extracted.media) {
        const rehosted = await this.tryRehost(organizationId, m.url);
        if (rehosted) rehostedMedia.push({ ...m, url: rehosted });
      }

      const normalizedExtracted = {
        ...extracted,
        media: rehostedMedia,
      };

      const draft = this.mapper.map(normalizedExtracted);

      await this.prisma.ingestionJob.update({
        where: { id: jobId },
        data: {
          status: 'ready',
          extracted: normalizedExtracted as never,
          proposedSections: draft.sections as never,
          proposedTheme: draft.theme as never,
          proposedMenuItems: draft.menuItemProposals as never,
        },
      });
    } catch (err) {
      this.logger.warn(`Ingestion ${jobId} failed: ${(err as Error).message}`);
      await this.prisma.ingestionJob
        .update({
          where: { id: jobId },
          data: { status: 'failed', errorMessage: (err as Error).message },
        })
        .catch((updateErr) => {
          this.logger.error(`Failed to record failure for job ${jobId}: ${(updateErr as Error).message}`);
        });
    }
  }

  /**
   * Apply a ready draft to the org's storefront. Writes proposedSections +
   * proposedTheme into Storefront. Menu items are not applied here (and are
   * always empty now — the menu agent owns that flow).
   */
  async apply(organizationId: string, jobId: string) {
    const job = await this.prisma.ingestionJob.findUnique({ where: { id: jobId } });
    if (!job) throw new Error('Job not found');
    if (job.organizationId !== organizationId) throw new Error('Job belongs to another org');
    if (job.status !== 'ready') {
      throw new Error(`Job is ${job.status}, not ready to apply`);
    }

    const sections = job.proposedSections;
    const theme = job.proposedTheme;
    if (!sections) throw new Error('Job has no proposed sections');

    await this.prisma.storefront.upsert({
      where: { organizationId },
      create: {
        organizationId,
        // Subdomain default — caller can rename via UpdateStorefront. Use the
        // orgId so we never collide; restaurants pick something prettier later.
        subdomain: organizationId,
        sections: sections as never,
        theme: (theme ?? undefined) as never,
      },
      update: {
        sections: sections as never,
        ...(theme ? { theme: theme as never } : {}),
      },
    });

    return this.prisma.ingestionJob.update({
      where: { id: jobId },
      data: { status: 'applied', appliedAt: new Date() },
    });
  }

  private async tryRehost(orgId: string, url: string): Promise<string | undefined> {
    try {
      return await this.uploads.uploadFromUrl(orgId, url);
    } catch (err) {
      this.logger.debug(`Skipped image ${url}: ${(err as Error).message}`);
      return undefined;
    }
  }
}
