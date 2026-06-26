import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { NOTIFICATION_QUEUE } from 'src/queues/queues.module';
import { SEND_NEWSLETTER_JOB, type SendNewsletterJobData } from 'src/notifications/email.service';
import { AttributionService } from '../attribution/attribution.service';
import { HeartbeatTriggerService } from './heartbeat-trigger.service';
import { HeartbeatEditorialService } from './heartbeat-editorial.service';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_CAP = 1; // hard cap: at most one heartbeat per org per week

export type ProposeResult = { ok: true; cycleId: string } | { ok: false; reason: string };

@Injectable()
export class HeartbeatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly triggers: HeartbeatTriggerService,
    private readonly editorial: HeartbeatEditorialService,
    private readonly attribution: AttributionService,
    @InjectQueue(NOTIFICATION_QUEUE) private readonly sendQueue: Queue,
  ) {}

  async propose(organizationId: string): Promise<ProposeResult> {
    const open = await this.prisma.heartbeatCycle.findFirst({
      where: { organizationId, status: 'PROPOSED' },
      select: { id: true },
    });
    if (open) return { ok: false, reason: 'open-cycle' };

    const weekAgo = new Date(Date.now() - WEEK_MS);
    const recent = await this.prisma.heartbeatCycle.count({
      where: { organizationId, createdAt: { gte: weekAgo }, status: { not: 'SKIPPED' } },
    });
    if (recent >= WEEKLY_CAP) return { ok: false, reason: 'weekly-cap' };

    const trigger = await this.triggers.detect(organizationId);
    if (!trigger) return { ok: false, reason: 'no-trigger' };

    const draft = await this.editorial.propose(organizationId, trigger);
    const cycle = await this.prisma.heartbeatCycle.create({
      data: {
        organizationId,
        triggerKind: trigger.kind,
        triggerDetail: trigger.detail,
        subject: draft.subject,
        bodyText: draft.bodyText,
      },
      select: { id: true },
    });
    return { ok: true, cycleId: cycle.id };
  }

  /**
   * Approve a PROPOSED cycle: send it on the existing newsletter rails, tagged
   * with a campaignKey so attribution can track taps + conversions. The tracked
   * CTA is injected per recipient in EmailService.sendNewsletterToRecipient.
   */
  async approve(
    cycleId: string,
  ): Promise<{ ok: true; newsletterId: string; recipientCount: number }> {
    const cycle = await this.prisma.heartbeatCycle.findUnique({ where: { id: cycleId } });
    if (!cycle) throw new NotFoundException('Heartbeat cycle not found');
    if (cycle.status !== 'PROPOSED') {
      throw new BadRequestException(`Cycle is ${cycle.status}, not PROPOSED`);
    }

    const recipients = await this.prisma.customer.findMany({
      where: {
        organizationId: cycle.organizationId,
        marketingOptIn: true,
        emailOptOut: false,
        email: { not: null },
      },
      select: { id: true, email: true },
    });

    // NB: campaignKey must not contain ':' — the attribution token packs fields colon-delimited.
    const campaignKey = `heartbeat-${cycle.id}`;
    const host = await this.resolveHost(cycle.organizationId);

    const newsletter = await this.prisma.newsletter.create({
      data: {
        organizationId: cycle.organizationId,
        subject: cycle.subject,
        bodyHtml: `<p>${escapeHtml(cycle.bodyText)}</p>`,
        bodyText: cycle.bodyText,
        promptUsed: `heartbeat:${cycle.triggerKind}`,
        status: 'SENDING',
        recipientCount: recipients.length,
        campaignKey,
      },
      select: { id: true },
    });

    if (recipients.length) {
      await this.prisma.newsletterRecipient.createMany({
        data: recipients.map((r) => ({
          newsletterId: newsletter.id,
          customerId: r.id,
          email: r.email!,
        })),
      });
    }

    await this.attribution.createCampaign(
      cycle.organizationId,
      campaignKey,
      host,
      recipients.map((r) => ({ customerId: r.id })),
    );

    // createMany doesn't return rows — read back the recipient IDs to enqueue.
    const rows = await this.prisma.newsletterRecipient.findMany({
      where: { newsletterId: newsletter.id },
      select: { id: true },
    });

    if (rows.length) {
      await this.sendQueue.addBulk(
        rows.map((r) => ({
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
    }

    await this.prisma.heartbeatCycle.update({
      where: { id: cycle.id },
      data: { status: 'SENT', newsletterId: newsletter.id },
    });

    return { ok: true, newsletterId: newsletter.id, recipientCount: recipients.length };
  }

  async skip(cycleId: string, reason?: string): Promise<void> {
    await this.prisma.heartbeatCycle.update({
      where: { id: cycleId },
      data: { status: 'SKIPPED', skipReason: reason ?? null },
    });
  }

  async updateText(cycleId: string, subject: string, bodyText: string): Promise<void> {
    await this.prisma.heartbeatCycle.update({
      where: { id: cycleId },
      data: { subject, bodyText },
    });
  }

  /**
   * Bare hostname for the org's storefront. Custom domain wins; otherwise the
   * tenant subdomain under STOREFRONT_BASE_DOMAIN. AttributionService.buildLink
   * wraps this as `https://<host>/?t=<token>`.
   */
  private async resolveHost(organizationId: string): Promise<string> {
    const sf = await this.prisma.storefront.findUnique({
      where: { organizationId },
      select: { subdomain: true, customDomain: true },
    });
    const base = process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com';
    return sf?.customDomain ?? `${sf?.subdomain ?? 'app'}.${base}`;
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
