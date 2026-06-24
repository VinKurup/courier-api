import { Injectable, Logger } from '@nestjs/common';
import twilio, { Twilio } from 'twilio';

export interface SmsSendInput {
  /** E.164 destination, e.g. +15551234567 */
  to: string;
  body: string;
}

/**
 * Thin wrapper around the Twilio SDK. Lives behind SmsService so feature code
 * never imports `twilio` directly. No-ops (returns sid: null) when env is not
 * configured, mirroring ResendClient — keeps local/dev and tests sendless.
 */
@Injectable()
export class TwilioClient {
  private readonly logger = new Logger(TwilioClient.name);
  private readonly client: Twilio | null;
  private readonly from: string;

  constructor() {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    this.from = process.env.TWILIO_FROM_NUMBER ?? '';
    if (!sid || !token || !this.from) {
      this.logger.warn('TWILIO_* env not fully set — SMS sends will be no-ops until configured.');
      this.client = null;
    } else {
      this.client = twilio(sid, token);
    }
  }

  async send(input: SmsSendInput): Promise<{ sid: string | null }> {
    if (!this.client) {
      this.logger.debug(`Skipping SMS (not configured): "${input.body}" → ${input.to}`);
      return { sid: null };
    }
    try {
      const msg = await this.client.messages.create({
        to: input.to,
        from: this.from,
        body: input.body,
      });
      return { sid: msg.sid };
    } catch (err) {
      this.logger.error(`Twilio send failed for ${input.to}: ${(err as Error).message}`);
      throw err; // re-throw so BullMQ marks the job failed and retries
    }
  }
}
