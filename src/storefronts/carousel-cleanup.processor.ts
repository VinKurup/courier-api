import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnModuleInit } from '@nestjs/common';
import { Job, Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { STOREFRONT_MAINTENANCE_QUEUE } from 'src/queues/queues.module';
import { isCouponLive } from 'src/coupons/coupons.service';

export const CAROUSEL_CLEANUP_JOB = 'carousel-cleanup';
const SCHEDULER_ID = 'carousel-cleanup-weekly';

interface CarouselSlide {
  couponId?: string;
}

interface StorefrontSection {
  type?: string;
  props?: Record<string, unknown>;
}

/**
 * Weekly sweep that physically prunes carousel slides whose backing coupon
 * is inactive/expired/not-yet-started. The render filter in StorefrontsService
 * hides these slides immediately; this job is the storage-side cleanup so
 * Storefront.sections JSON doesn't grow forever.
 *
 * Idempotent: a slide is only kept if its couponId still resolves to a live
 * coupon. Re-running the job changes nothing.
 */
@Processor(STOREFRONT_MAINTENANCE_QUEUE)
export class CarouselCleanupProcessor extends WorkerHost implements OnModuleInit {
  private readonly logger = new Logger(CarouselCleanupProcessor.name);

  constructor(
    @InjectQueue(STOREFRONT_MAINTENANCE_QUEUE) private readonly queue: Queue,
    private readonly prisma: PrismaService,
  ) {
    super();
  }

  async onModuleInit(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SCHEDULER_ID,
      { pattern: '0 3 * * 0' }, // Sundays at 03:00
      { name: CAROUSEL_CLEANUP_JOB, data: {} },
    );
  }

  async process(job: Job): Promise<void> {
    if (job.name !== CAROUSEL_CLEANUP_JOB) {
      this.logger.warn(`Unknown job: ${job.name}`);
      return;
    }
    await this.sweep();
  }

  private async sweep(): Promise<void> {
    const storefronts = await this.prisma.storefront.findMany({
      select: { id: true, organizationId: true, sections: true },
    });
    const now = new Date();
    let updated = 0;
    let slidesPruned = 0;

    for (const storefront of storefronts) {
      const sections = storefront.sections as StorefrontSection[] | null;
      if (!Array.isArray(sections)) continue;

      const couponIds = new Set<string>();
      for (const section of sections) {
        if (section?.type !== 'carousel') continue;
        const slides = section.props?.slides as CarouselSlide[] | undefined;
        if (!Array.isArray(slides)) continue;
        for (const slide of slides) {
          if (slide?.couponId) couponIds.add(slide.couponId);
        }
      }
      if (couponIds.size === 0) continue;

      const coupons = await this.prisma.coupon.findMany({
        where: {
          id: { in: [...couponIds] },
          organizationId: storefront.organizationId,
        },
        select: { id: true, isActive: true, startsAt: true, expiresAt: true },
      });
      const couponMap = new Map(coupons.map((c) => [c.id, c]));

      let changed = false;
      const newSections = sections.map((section) => {
        if (section?.type !== 'carousel') return section;
        const slides = section.props?.slides as CarouselSlide[] | undefined;
        if (!Array.isArray(slides)) return section;
        const kept = slides.filter((slide) => {
          if (!slide?.couponId) return true;
          const coupon = couponMap.get(slide.couponId);
          if (!coupon) return false;
          return isCouponLive(coupon, now);
        });
        if (kept.length === slides.length) return section;
        changed = true;
        slidesPruned += slides.length - kept.length;
        return { ...section, props: { ...section.props, slides: kept } };
      });

      if (changed) {
        await this.prisma.storefront.update({
          where: { id: storefront.id },
          data: { sections: newSections as unknown as object },
        });
        updated++;
      }
    }

    this.logger.log(
      `Carousel cleanup: scanned ${storefronts.length} storefronts, updated ${updated}, pruned ${slidesPruned} dead slides`,
    );
  }
}
