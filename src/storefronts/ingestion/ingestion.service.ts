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
   * Synchronous orchestrator — crawls, extracts, maps, persists a job in one
   * call. Returns the job once `status === 'ready'` (or 'failed').
   *
   * Synchronous because the agent flow ("hey, port my site at X") expects to
   * see the proposal and react. If this becomes too slow we'll move it behind a
   * BullMQ queue and stream progress events.
   */
  async ingest(organizationId: string, sourceUrl: string) {
    // Ingestion ports an existing site into an existing restaurant's storefront.
    // It does NOT create a Restaurant — that flow is handled separately (admin
    // onboarding). Refuse here rather than silently writing a half-state where
    // Storefront has data but the org has no Restaurant.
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

    try {
      const pages = await this.crawler.crawl(sourceUrl);
      if (pages.length === 0) throw new Error('No pages could be crawled');

      await this.prisma.ingestionJob.update({
        where: { id: job.id },
        data: { status: 'extracting' },
      });

      const extracted = await this.extractor.extract(pages);

      // Re-host the hero image and gallery images on our CDN so the storefront
      // never references the source's CDN. Failures here are non-fatal — we
      // skip the broken image and keep going.
      const rehostedHero = extracted.hero?.imageUrl
        ? await this.tryRehost(organizationId, extracted.hero.imageUrl)
        : undefined;
      const rehostedGallery: string[] = [];
      for (const url of extracted.gallery?.imageUrls ?? []) {
        const rehosted = await this.tryRehost(organizationId, url);
        if (rehosted) rehostedGallery.push(rehosted);
      }

      const normalizedExtracted = {
        ...extracted,
        hero: { ...extracted.hero, imageUrl: rehostedHero ?? extracted.hero?.imageUrl },
        gallery: { imageUrls: rehostedGallery },
      };

      const draft = this.mapper.map(normalizedExtracted);

      const updated = await this.prisma.ingestionJob.update({
        where: { id: job.id },
        data: {
          status: 'ready',
          extracted: normalizedExtracted as never,
          proposedSections: draft.sections as never,
          proposedTheme: draft.theme as never,
          proposedMenuItems: draft.menuItemProposals as never,
        },
      });
      return updated;
    } catch (err) {
      this.logger.warn(`Ingestion ${job.id} failed: ${(err as Error).message}`);
      return this.prisma.ingestionJob.update({
        where: { id: job.id },
        data: { status: 'failed', errorMessage: (err as Error).message },
      });
    }
  }

  /**
   * Apply a ready draft to the org's storefront. Writes proposedSections +
   * proposedTheme into Storefront. Menu items are intentionally NOT applied —
   * pricing/modifiers/categories require human review.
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
