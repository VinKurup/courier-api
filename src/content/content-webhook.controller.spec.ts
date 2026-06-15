import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ContentWebhookController } from './content-webhook.controller';
import { ContentRenderService } from './content-render.service';
import { ContentTokenService } from './content-token.service';

describe('ContentWebhookController', () => {
  let controller: ContentWebhookController;
  let tokens: ContentTokenService;
  const renderService = { checkAndFinalize: vi.fn() };
  const cache = { get: vi.fn(), set: vi.fn() };

  beforeEach(async () => {
    process.env.APP_CONTENT_SECRET = 'test-secret';
    const moduleRef = await Test.createTestingModule({
      controllers: [ContentWebhookController],
      providers: [
        ContentTokenService,
        { provide: ContentRenderService, useValue: renderService },
        { provide: CACHE_MANAGER, useValue: cache },
      ],
    }).compile();
    controller = moduleRef.get(ContentWebhookController);
    tokens = moduleRef.get(ContentTokenService);
    vi.clearAllMocks();
    cache.get.mockResolvedValue(undefined);
  });

  it('verifies the token and triggers a poll-confirm', async () => {
    const token = tokens.sign('webhook', 'cyc_1');
    const res = await controller.handleShotstackWebhook(token, { status: 'done' });
    expect(res).toEqual({ received: true });
    expect(renderService.checkAndFinalize).toHaveBeenCalledWith('cyc_1');
  });

  it('rejects an invalid token without polling', async () => {
    await expect(controller.handleShotstackWebhook('garbage', { status: 'done' })).rejects.toThrow();
    expect(renderService.checkAndFinalize).not.toHaveBeenCalled();
  });

  it('short-circuits duplicate deliveries via cache', async () => {
    cache.get.mockResolvedValue(true);
    const token = tokens.sign('webhook', 'cyc_1');
    const res = await controller.handleShotstackWebhook(token, { status: 'done' });
    expect(res).toEqual({ received: true });
    expect(renderService.checkAndFinalize).not.toHaveBeenCalled();
  });
});
