import { Controller, Post, Req, Headers, BadRequestException, Logger, Inject } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { Public } from 'src/auth/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';

interface ResendEvent {
  type: string;
  created_at: string;
  data: {
    email_id?: string;
    to?: string | string[];
    bounce?: { type?: string; subType?: string };
    [key: string]: unknown;
  };
}

@Controller('webhooks/resend')
export class ResendWebhooksController {
  private readonly logger = new Logger(ResendWebhooksController.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Resend webhook — signed via Svix headers. We honor `email.bounced` (hard
   * bounces only — soft bounces self-resolve) and `email.complained` (spam
   * complaint) by flipping the matching Customer to emailOptOut=true. All
   * other events are logged and ignored.
   *
   * Idempotency: 24h cache keyed on svix-id.
   */
  @Post()
  @Public()
  async handle(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') svixId: string,
    @Headers('svix-timestamp') svixTimestamp: string,
    @Headers('svix-signature') svixSignature: string,
  ): Promise<{ received: true }> {
    const secret = process.env.RESEND_WEBHOOK_SECRET;
    if (!secret || secret.startsWith('whsec_REPLACE_')) {
      this.logger.error('RESEND_WEBHOOK_SECRET is not set');
      throw new BadRequestException('Webhook secret not configured');
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    let event: ResendEvent;
    try {
      const wh = new Webhook(secret);
      event = wh.verify(rawBody.toString('utf8'), {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ResendEvent;
    } catch {
      throw new BadRequestException('Invalid Resend webhook signature');
    }

    if (svixId) {
      const cacheKey = `resend_event:${svixId}`;
      const seen = await this.cache.get<boolean>(cacheKey);
      if (seen) {
        this.logger.debug(`Duplicate Resend event ${svixId} ignored`);
        return { received: true };
      }
      await this.cache.set(cacheKey, true, 24 * 60 * 60 * 1000);
    }

    const recipient = normalizeRecipient(event.data.to);
    this.logger.log(`Resend webhook: ${event.type} (${recipient ?? 'no-recipient'})`);

    const resendMessageId = typeof event.data.email_id === 'string' ? event.data.email_id : null;

    if (event.type === 'email.bounced') {
      // Only hard-bounce on permanent failures. Resend's bounce.type for hard
      // bounces is "Permanent"; treat anything else as transient.
      const bounceType = event.data.bounce?.type ?? '';
      if (bounceType.toLowerCase() !== 'permanent') {
        this.logger.debug(`Ignoring non-permanent bounce (${bounceType}) for ${recipient}`);
        return { received: true };
      }
      await this.optOutByEmail(recipient, 'hard bounce', { revokeMarketing: false });
      await this.flipNewsletterRecipientStatus(resendMessageId, 'BOUNCED');
    } else if (event.type === 'email.complained') {
      // A spam complaint revokes marketing consent specifically — keep the
      // customer reachable for transactional (order receipts) only after a
      // complaint, since the user told their provider they don't want our mail.
      // emailOptOut covers all email; marketingOptIn=false additionally
      // signals "never enroll this customer in a future newsletter."
      await this.optOutByEmail(recipient, 'complaint', { revokeMarketing: true });
      await this.flipNewsletterRecipientStatus(resendMessageId, 'COMPLAINED');
    }

    return { received: true };
  }

  private async optOutByEmail(
    email: string | null,
    reason: string,
    opts: { revokeMarketing: boolean },
  ): Promise<void> {
    if (!email) return;
    const result = await this.prisma.customer.updateMany({
      where: { email, emailOptOut: false },
      data: {
        emailOptOut: true,
        ...(opts.revokeMarketing ? { marketingOptIn: false } : {}),
      },
    });
    if (result.count > 0) {
      this.logger.log(`Opted out ${result.count} customer(s) for ${email} (${reason})`);
    }
  }

  /**
   * Update the per-recipient newsletter row matching this Resend message id.
   * No-op if the bounce/complaint is for a transactional email — those have
   * no NewsletterRecipient row to correlate against.
   */
  private async flipNewsletterRecipientStatus(
    resendMessageId: string | null,
    status: 'BOUNCED' | 'COMPLAINED',
  ): Promise<void> {
    if (!resendMessageId) return;
    const result = await this.prisma.newsletterRecipient.updateMany({
      where: { resendId: resendMessageId },
      data: { status },
    });
    if (result.count > 0) {
      this.logger.log(`Marked ${result.count} newsletter recipient(s) ${status} (resendId=${resendMessageId})`);
    }
  }
}

function normalizeRecipient(to: string | string[] | undefined): string | null {
  if (!to) return null;
  return Array.isArray(to) ? (to[0] ?? null) : to;
}
