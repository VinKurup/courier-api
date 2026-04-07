import { Controller, Post, Req, Headers, BadRequestException, Logger, Inject } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { Public } from 'src/auth/public.decorator';
import { UsersService } from 'src/users/users.service';
import { OrganizationsService } from 'src/organizations/organizations.service';

interface ClerkWebhookEvent {
  type: string;
  data: {
    id: string;
    [key: string]: unknown;
  };
}

@Controller('webhooks')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly organizationsService: OrganizationsService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  @Post('clerk')
  @Public()
  async handleClerkWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('svix-id') svixId: string,
    @Headers('svix-timestamp') svixTimestamp: string,
    @Headers('svix-signature') svixSignature: string,
  ): Promise<{ received: true }> {
    const secret = process.env.CLERK_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('CLERK_WEBHOOK_SECRET is not set');
      throw new BadRequestException('Webhook secret not configured');
    }

    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    let event: ClerkWebhookEvent;
    try {
      const wh = new Webhook(secret);
      event = wh.verify(rawBody.toString('utf8'), {
        'svix-id': svixId,
        'svix-timestamp': svixTimestamp,
        'svix-signature': svixSignature,
      }) as ClerkWebhookEvent;
    } catch {
      throw new BadRequestException('Invalid webhook signature');
    }

    this.logger.log(`Clerk webhook: ${event.type} (${event.data.id})`);

    switch (event.type) {
      case 'user.created':
        await this.handleUserCreated(event.data.id);
        break;
      case 'user.deleted':
        await this.handleUserDeleted(event.data.id);
        break;
      case 'organization.created':
        await this.handleOrgCreated(event.data.id);
        break;
      case 'organization.deleted':
        await this.handleOrgDeleted(event.data.id);
        break;
      default:
        this.logger.debug(`Unhandled webhook type: ${event.type}`);
    }

    return { received: true };
  }

  private async handleUserCreated(userId: string): Promise<void> {
    const existing = await this.usersService.findOne({ id: userId });
    if (existing) return;
    await this.usersService.create({ id: userId });
    this.logger.log(`Created user ${userId} via webhook`);
  }

  private async handleUserDeleted(userId: string): Promise<void> {
    const existing = await this.usersService.findOne({ id: userId });
    if (!existing) return;
    await this.usersService.remove({ id: userId });
    await this.clearAuthCache();
    this.logger.log(`Deleted user ${userId} via webhook`);
  }

  private async handleOrgCreated(orgId: string): Promise<void> {
    const existing = await this.organizationsService.findOne({ id: orgId });
    if (existing) return;
    await this.organizationsService.create({ id: orgId });
    this.logger.log(`Created organization ${orgId} via webhook`);
  }

  private async handleOrgDeleted(orgId: string): Promise<void> {
    const existing = await this.organizationsService.findOne({ id: orgId });
    if (!existing) return;
    await this.organizationsService.remove({ id: orgId });
    await this.clearAuthCache();
    this.logger.log(`Deleted organization ${orgId} via webhook`);
  }

  /** Flush all cached auth results so deleted users/orgs are rejected immediately */
  private async clearAuthCache(): Promise<void> {
    try {
      await (this.cache.stores[0] as unknown as { clear(): Promise<void> }).clear();
    } catch {
      this.logger.warn('Failed to clear auth cache — tokens will expire within 60s');
    }
  }
}
