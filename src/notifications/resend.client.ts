import { Injectable, Logger } from '@nestjs/common';
import { Resend } from 'resend';

export interface SendInput {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: { name: string; value: string }[];
}

/**
 * Thin wrapper around the Resend SDK. Lives behind EmailService so feature
 * code never imports `resend` directly; swap providers here if we ever leave.
 */
@Injectable()
export class ResendClient {
  private readonly logger = new Logger(ResendClient.name);
  private readonly resend: Resend | null;
  /** Set on staging (comma-separated): every other address is skipped. Empty = no limit. */
  private readonly onlyTo = (process.env.EMAIL_ONLY_TO ?? '')
    .split(',')
    .map((address) => address.trim().toLowerCase())
    .filter(Boolean);

  constructor() {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey || apiKey.startsWith('re_REPLACE_')) {
      this.logger.warn('RESEND_API_KEY not set — email sends will be no-ops until configured.');
      this.resend = null;
    } else {
      this.resend = new Resend(apiKey);
    }
  }

  async send(input: SendInput): Promise<{ id: string | null }> {
    if (!this.resend) {
      this.logger.debug(`Skipping send (no API key): "${input.subject}" → ${input.to}`);
      return { id: null };
    }
    if (this.onlyTo.length > 0 && !this.onlyTo.includes(input.to.trim().toLowerCase())) {
      this.logger.log(`Skipping send (not in EMAIL_ONLY_TO): "${input.subject}"`);
      return { id: null };
    }
    const result = await this.resend.emails.send({
      from: input.from,
      to: input.to,
      replyTo: input.replyTo,
      subject: input.subject,
      html: input.html,
      text: input.text,
      headers: input.headers,
      tags: input.tags,
    });
    if (result.error) {
      throw new Error(`Resend send failed: ${result.error.message}`);
    }
    return { id: result.data?.id ?? null };
  }
}
