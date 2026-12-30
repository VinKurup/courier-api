import { Controller, Post, Req, Headers, Header, BadRequestException, Logger } from '@nestjs/common';
import type { Request } from 'express';
import twilio from 'twilio';
import { Public } from 'src/auth/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { phoneMatchVariants } from './phone.util';

const STOP_KEYWORDS = new Set(['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT']);
const START_KEYWORDS = new Set(['START', 'YES', 'UNSTOP']);

/**
 * Inbound SMS webhook. Twilio already honors STOP at the carrier (Advanced
 * Opt-Out is on by default for toll-free) — this endpoint only mirrors the
 * decision into our DB so we stop enqueuing texts Twilio would reject. The body
 * arrives application/x-www-form-urlencoded; Nest's default urlencoded parser
 * populates req.body, which is also what Twilio's signature is computed over.
 *
 * Configure Twilio Console -> the toll-free number -> Messaging -> "A message
 * comes in" -> POST -> TWILIO_INBOUND_WEBHOOK_URL.
 */
@Controller('webhooks/twilio')
export class TwilioWebhooksController {
  private readonly logger = new Logger(TwilioWebhooksController.name);

  constructor(private readonly prisma: PrismaService) {}

  @Post()
  @Public()
  @Header('Content-Type', 'text/xml; charset=utf-8')
  async handle(@Req() req: Request, @Headers('x-twilio-signature') signature: string | undefined): Promise<string> {
    const token = process.env.TWILIO_AUTH_TOKEN;
    const url = process.env.TWILIO_INBOUND_WEBHOOK_URL;
    if (!token || !url) {
      this.logger.error('TWILIO_AUTH_TOKEN / TWILIO_INBOUND_WEBHOOK_URL not set');
      throw new BadRequestException('Twilio webhook not configured');
    }

    const params = (req.body ?? {}) as Record<string, string>;
    // Test seam: validateRequest can't run without a real signature in unit tests.
    const skipVerify = process.env.TWILIO_WEBHOOK_SKIP_VERIFY === 'true';
    if (!skipVerify && !twilio.validateRequest(token, signature ?? '', url, params)) {
      throw new BadRequestException('Invalid Twilio signature');
    }

    const from = params.From ?? '';
    const bodyText = (params.Body ?? '').trim().toUpperCase();

    if (STOP_KEYWORDS.has(bodyText)) {
      await this.setOptIn(from, false, 'inbound STOP');
    } else if (START_KEYWORDS.has(bodyText)) {
      await this.setOptIn(from, true, 'inbound START');
    }

    // Empty TwiML — Twilio's Advanced Opt-Out sends its own confirmation reply.
    return '<Response></Response>';
  }

  private async setOptIn(fromE164: string, value: boolean, reason: string): Promise<void> {
    const variants = phoneMatchVariants(fromE164);
    if (!variants.length) return;
    // Match by phone across ALL organizations (no org filter): a carrier STOP is
    // the person opting out, not one restaurant's customer — sending after STOP
    // violates TCPA/CASL regardless of which org sent it. START symmetrically
    // restores them. This is deliberate.
    const result = await this.prisma.customer.updateMany({
      where: { phone: { in: variants }, smsOptIn: !value },
      data: value
        ? { smsOptIn: true, smsOptInAt: new Date(), smsOptInSource: 'sms-start' }
        : { smsOptIn: false },
    });
    if (result.count > 0) {
      this.logger.log(`Set smsOptIn=${value} for ${result.count} customer(s) (${reason})`);
    }
  }
}
