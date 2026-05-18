import { Controller, Get, Param, Header, Logger } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailService } from './email.service';

@Controller('u')
export class UnsubscribeController {
  private readonly logger = new Logger(UnsubscribeController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
  ) {}

  /**
   * One-click unsubscribe link. Stateless: token = base64url(customerId).hmac,
   * verified against APP_UNSUBSCRIBE_SECRET. Sets Customer.emailOptOut=true and
   * returns a plain HTML confirmation page. Invalid tokens get the same UX
   * shell with an error — never reveal whether a token is structurally valid.
   */
  @Get(':token')
  @Public()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async unsubscribe(@Param('token') token: string): Promise<string> {
    const customerId = this.email.verifyUnsubscribeToken(token);
    if (!customerId) {
      this.logger.warn('Invalid unsubscribe token');
      return renderPage(
        'Link expired',
        "This unsubscribe link isn't valid. Reply to any of our emails to be removed manually.",
      );
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, emailOptOut: true, email: true },
    });
    if (!customer) {
      // Token verified but customer is gone — still tell the user they're done.
      return renderPage('You’re unsubscribed', 'You won’t receive any more emails from us.');
    }

    if (!customer.emailOptOut) {
      await this.prisma.customer.update({
        where: { id: customerId },
        data: { emailOptOut: true },
      });
      this.logger.log(`Customer ${customerId} unsubscribed`);
    }

    return renderPage(
      'You’re unsubscribed',
      'You won’t receive any more emails from us. Changed your mind? Reply to any past email and we’ll re-enable updates.',
    );
  }
}

function renderPage(heading: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#222;">
  <div style="max-width:520px;margin:80px auto;padding:40px;background:#fff;border-radius:8px;text-align:center;">
    <h1 style="margin:0 0 12px;font-size:22px;">${escapeHtml(heading)}</h1>
    <p style="margin:0;font-size:15px;color:#555;line-height:1.5;">${escapeHtml(message)}</p>
  </div>
</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
