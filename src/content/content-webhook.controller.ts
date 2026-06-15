import { BadRequestException, Body, Controller, Inject, Logger, Post, Query } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Public } from 'src/auth/public.decorator';
import { ContentRenderService } from './content-render.service';
import { ContentTokenService } from './content-token.service';

@Controller('content/webhooks')
export class ContentWebhookController {
  private readonly logger = new Logger(ContentWebhookController.name);

  constructor(
    private readonly tokens: ContentTokenService,
    private readonly renderService: ContentRenderService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Shotstack render callback. Callbacks are NOT signed by Shotstack, so the
   * body is untrusted; the per-render HMAC token in the URL proves the callback
   * targets a render we created, and checkAndFinalize re-polls Shotstack's
   * status API as the source of truth before any state change.
   */
  @Post('shotstack')
  @Public()
  async handleShotstackWebhook(
    @Query('token') token: string,
    @Body() body: { status?: string },
  ): Promise<{ received: true }> {
    const cycleId = this.tokens.verify('webhook', token ?? '');
    if (!cycleId) {
      this.logger.warn('Shotstack webhook with invalid token');
      throw new BadRequestException('Invalid webhook token');
    }

    const cacheKey = `shotstack_cb:${cycleId}:${body?.status ?? 'unknown'}`;
    if (await this.cache.get<boolean>(cacheKey)) {
      return { received: true };
    }
    await this.cache.set(cacheKey, true, 60 * 60 * 1000);

    this.logger.log(`Shotstack callback for cycle ${cycleId} (reported: ${body?.status ?? '?'})`);
    await this.renderService.checkAndFinalize(cycleId);
    return { received: true };
  }
}
