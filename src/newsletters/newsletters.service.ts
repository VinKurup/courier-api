import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import { SEND_NEWSLETTER_JOB, type SendNewsletterJobData } from 'src/notifications/email.service';
import { NewsletterComposerService } from './newsletter-composer.service';

@Injectable()
export class NewslettersService {
  private readonly logger = new Logger(NewslettersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly composer: NewsletterComposerService,
    @InjectQueue(NOTIFICATION_QUEUE) private readonly queue: Queue,
  ) {}

  /**
   * Marketing audience for this org: customers who explicitly opted in, are
   * not transactionally suppressed (unsubscribe / bounce / complaint), and
   * have a deliverable email on file.
   */
  async audienceCount(organizationId: string): Promise<number> {
    return this.prisma.customer.count({
      where: {
        organizationId,
        marketingOptIn: true,
        emailOptOut: false,
        email: { not: null },
      },
    });
  }

  async list(
    organizationId: string,
    limit = 50,
  ): Promise<
    Array<{
      id: string;
      subject: string;
      status: string;
      recipientCount: number;
      sentAt: Date | null;
      createdAt: Date;
      sentCount: number;
      bouncedCount: number;
    }>
  > {
    const rows = await this.prisma.newsletter.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        subject: true,
        status: true,
        recipientCount: true,
        sentAt: true,
        createdAt: true,
        recipients: { select: { status: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      subject: r.subject,
      status: r.status,
      recipientCount: r.recipientCount,
      sentAt: r.sentAt,
      createdAt: r.createdAt,
      sentCount: r.recipients.filter((x) => x.status === 'SENT').length,
      bouncedCount: r.recipients.filter((x) => x.status === 'BOUNCED' || x.status === 'COMPLAINED').length,
    }));
  }

  /**
   * Pull the cached draft, persist a Newsletter + one NewsletterRecipient per
   * eligible customer, and enqueue one send job per recipient. Drafts are
   * deleted from the cache so the same draftId can't be confirmed twice.
   *
   * Why per-recipient jobs and not one fanout job: each Resend call has its
   * own retry/backoff envelope, and per-recipient bounce status is easier to
   * write from a tight job context than from a sweeping batch.
   */
  async confirmAndSend(
    organizationId: string,
    draftId: string,
  ): Promise<{ newsletterId: string; recipientCount: number }> {
    const draft = await this.composer.getDraft(draftId, organizationId);
    if (!draft) throw new NotFoundException('Draft not found or expired');

    const recipients = await this.prisma.customer.findMany({
      where: {
        organizationId,
        marketingOptIn: true,
        emailOptOut: false,
        email: { not: null },
      },
      select: { id: true, email: true },
    });

    if (recipients.length === 0) {
      throw new BadRequestException('No subscribers to send to');
    }

    const newsletter = await this.prisma.$transaction(async (tx) => {
      const created = await tx.newsletter.create({
        data: {
          organizationId,
          subject: draft.subject,
          bodyHtml: draft.bodyHtml,
          bodyText: draft.bodyText,
          promptUsed: draft.promptUsed,
          status: 'SENDING',
          recipientCount: recipients.length,
        },
      });
      await tx.newsletterRecipient.createMany({
        data: recipients.map((r) => ({
          newsletterId: created.id,
          customerId: r.id,
          email: r.email!,
        })),
      });
      return created;
    });

    // Read back the recipient IDs in one query — createMany doesn't return rows.
    const created = await this.prisma.newsletterRecipient.findMany({
      where: { newsletterId: newsletter.id },
      select: { id: true },
    });

    await this.queue.addBulk(
      created.map((r) => ({
        name: SEND_NEWSLETTER_JOB,
        data: { recipientId: r.id } satisfies SendNewsletterJobData,
        opts: {
          // Idempotent: re-enqueuing the same recipient is a no-op for BullMQ.
          jobId: `newsletter-recipient-${r.id}`,
          attempts: 4,
          backoff: { type: 'exponential', delay: 10_000 },
        },
      })),
    );

    await this.composer.deleteDraft(draftId);

    this.logger.log(`Enqueued newsletter ${newsletter.id} for org ${organizationId} (${recipients.length} recipients)`);

    return { newsletterId: newsletter.id, recipientCount: recipients.length };
  }
}
