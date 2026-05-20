import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { UploadsService } from 'src/uploads/uploads.service';
import { CrawlerService } from './crawler.service';
import { ExtractorService } from './extractor.service';
import type { ExtractedSite, ExtractedTextSnippet } from './extractor.service';

interface IngestSummary {
  imageCount: number;
  imageFetchFailures: number;
  colorCount: number;
  fontCount: number;
  textSnippetCount: number;
}

@Injectable()
export class IngestionService {
  private readonly logger = new Logger(IngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploads: UploadsService,
    private readonly crawler: CrawlerService,
    private readonly extractor: ExtractorService,
  ) {}

  /**
   * Start an ingestion job. Creates the IngestionJob row, kicks off the
   * crawl/extract/persist work in the background, and returns the job row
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
   * elapses, whichever comes first.
   *
   * Org isolation is enforced on every check, not just the first one.
   */
  async getJob(organizationId: string, jobId: string, opts: { waitForCompletion?: boolean; maxWaitMs?: number } = {}) {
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
   * The actual work — crawl → extract → re-host images → persist assets to
   * the org's StorefrontAsset library. Runs outside the request lifecycle.
   * All exceptions are caught and recorded on the job row.
   *
   * No composition happens here. The dev arranges the storefront in the
   * builder UI by picking from the library this job populated.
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
      const summary = await this.persistAssets(organizationId, jobId, extracted);

      await this.prisma.ingestionJob.update({
        where: { id: jobId },
        data: {
          status: 'ready',
          // Keep the raw extraction for debugging/inspection. proposedSections
          // is intentionally null — the dev composes from the asset library.
          extracted: extracted as never,
          proposedSections: Prisma.JsonNull,
          proposedTheme: (extracted.theme ?? {}) as never,
          proposedMenuItems: Prisma.JsonNull,
        },
      });

      this.logger.log(
        `Ingestion ${jobId} ready: ${summary.imageCount} images (${summary.imageFetchFailures} failed), ` +
          `${summary.colorCount} colors, ${summary.fontCount} fonts, ${summary.textSnippetCount} text snippets`,
      );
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
   * Mark an ingestion job as applied. No-op for the storefront itself — assets
   * were already persisted to StorefrontAsset during runJob. Kept so legacy
   * agent flows that call ApplyIngestedDraft don't error; new flows can skip it.
   */
  async apply(organizationId: string, jobId: string) {
    const job = await this.prisma.ingestionJob.findUnique({ where: { id: jobId } });
    if (!job) throw new Error('Job not found');
    if (job.organizationId !== organizationId) throw new Error('Job belongs to another org');
    if (job.status !== 'ready' && job.status !== 'applied') {
      throw new Error(`Job is ${job.status}, not ready to apply`);
    }
    return this.prisma.ingestionJob.update({
      where: { id: jobId },
      data: { status: 'applied', appliedAt: new Date() },
    });
  }

  /**
   * Write images, theme tokens (colors + fonts), and text snippets into
   * StorefrontAsset rows for this org. Returns counts for the job log.
   *
   * Image rehosting failures are logged at warn level (not debug) so the
   * "wrong/missing images" failure mode surfaces during pilot ingests.
   */
  private async persistAssets(organizationId: string, jobId: string, extracted: ExtractedSite): Promise<IngestSummary> {
    let imageFetchFailures = 0;
    const imagePayloads: Prisma.StorefrontAssetCreateManyInput[] = [];

    for (const m of extracted.media ?? []) {
      const rehosted = await this.tryRehost(organizationId, m.url);
      if (!rehosted) {
        imageFetchFailures++;
        continue;
      }
      imagePayloads.push({
        organizationId,
        ingestionJobId: jobId,
        kind: 'IMAGE',
        payload: {
          url: rehosted.url,
          alt: m.altText,
          width: rehosted.width,
          height: rehosted.height,
        } as Prisma.InputJsonValue,
        sourceUrl: m.url,
        sourcePage: m.sourceUrl,
        contextHint: m.contextHint,
      });
    }

    const colorPayloads = this.themeToColorAssets(organizationId, jobId, extracted);
    const fontPayloads = this.themeToFontAssets(organizationId, jobId, extracted);
    const textPayloads = this.textSnippetsToAssets(organizationId, jobId, extracted.textSnippets ?? []);

    const all = [...imagePayloads, ...colorPayloads, ...fontPayloads, ...textPayloads];
    if (all.length > 0) {
      await this.prisma.storefrontAsset.createMany({ data: all });
    }

    return {
      imageCount: imagePayloads.length,
      imageFetchFailures,
      colorCount: colorPayloads.length,
      fontCount: fontPayloads.length,
      textSnippetCount: textPayloads.length,
    };
  }

  private themeToColorAssets(
    organizationId: string,
    jobId: string,
    extracted: ExtractedSite,
  ): Prisma.StorefrontAssetCreateManyInput[] {
    const t = extracted.theme ?? {};
    const colors: Array<[string | undefined, string]> = [
      [t.primaryColor, 'primary'],
      [t.accentColor, 'accent'],
      [t.backgroundColor, 'background'],
      [t.textColor, 'text'],
    ];
    return colors
      .filter(([hex]) => Boolean(hex))
      .map(([hex, role]) => ({
        organizationId,
        ingestionJobId: jobId,
        kind: 'COLOR' as const,
        payload: { hex, role } as Prisma.InputJsonValue,
        contextHint: role,
      }));
  }

  private themeToFontAssets(
    organizationId: string,
    jobId: string,
    extracted: ExtractedSite,
  ): Prisma.StorefrontAssetCreateManyInput[] {
    const t = extracted.theme ?? {};
    const fonts: Array<[string | undefined, string]> = [
      [t.headingFont, 'heading'],
      [t.bodyFont, 'body'],
    ];
    return fonts
      .filter(([family]) => Boolean(family))
      .map(([family, role]) => ({
        organizationId,
        ingestionJobId: jobId,
        kind: 'FONT' as const,
        payload: { family, role } as Prisma.InputJsonValue,
        contextHint: role,
      }));
  }

  private textSnippetsToAssets(
    organizationId: string,
    jobId: string,
    snippets: ExtractedTextSnippet[],
  ): Prisma.StorefrontAssetCreateManyInput[] {
    return snippets.map((s) => ({
      organizationId,
      ingestionJobId: jobId,
      kind: 'TEXT' as const,
      payload: {
        content: s.content,
        kind: s.kind,
      } as Prisma.InputJsonValue,
      sourcePage: s.sourceUrl,
      contextHint: s.contextHint,
    }));
  }

  private async tryRehost(
    orgId: string,
    url: string,
  ): Promise<{ url: string; width?: number; height?: number } | undefined> {
    try {
      // skipAssetRow: the ingestion pipeline writes its own StorefrontAsset
      // rows with sourceUrl/sourcePage/contextHint already populated.
      const result = await this.uploads.uploadFromUrl(orgId, url, { skipAssetRow: true });
      return { url: result.url, width: result.width, height: result.height };
    } catch (err) {
      this.logger.warn(`Image rehost failed for ${url}: ${(err as Error).message}`);
      return undefined;
    }
  }
}
