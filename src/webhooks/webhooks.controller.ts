import { Controller, Post, Req, Headers, BadRequestException, Logger, Inject } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import type { Request } from 'express';
import { Webhook } from 'svix';
import { Public } from 'src/auth/public.decorator';
import { UsersService } from 'src/users/users.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { AllowedDriversService } from 'src/allowed-drivers/allowed-drivers.service';
import { DoorDashService } from 'src/doordash/doordash.service';
import type { DoorDashWebhookEvent } from 'src/doordash/doordash.types';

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
    private readonly allowedDriversService: AllowedDriversService,
    private readonly doorDashService: DoorDashService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /** DoorDash Drive sends delivery status updates here. Idempotent on event_id. */
  @Post('doordash')
  @Public()
  async handleDoorDashWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-doordash-signature') signature: string,
  ): Promise<{ received: true }> {
    const rawBody = req.rawBody;
    if (!rawBody) {
      throw new BadRequestException('Missing raw body');
    }

    if (!this.doorDashService.verifyWebhookSignature(rawBody, signature)) {
      throw new BadRequestException('Invalid DoorDash webhook signature');
    }

    let event: DoorDashWebhookEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as DoorDashWebhookEvent;
    } catch {
      throw new BadRequestException('Malformed DoorDash webhook payload');
    }

    // Idempotency: short-circuit if we've already processed this event_id.
    if (event.event_id) {
      const cacheKey = `doordash_event:${event.event_id}`;
      const seen = await this.cache.get<boolean>(cacheKey);
      if (seen) {
        this.logger.debug(`Duplicate DoorDash event ${event.event_id} ignored`);
        return { received: true };
      }
      await this.cache.set(cacheKey, true, 24 * 60 * 60 * 1000);
    }

    this.logger.log(`DoorDash webhook: ${event.event_name} (${event.external_delivery_id})`);
    await this.doorDashService.handleEvent(event);
    return { received: true };
  }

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
      case 'user.created': {
        const raw = event.data.email_addresses as { email_address: string }[] | undefined;
        const emails = raw?.map((e) => e.email_address) ?? [];
        await this.handleUserCreated(event.data.id, emails);
        break;
      }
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

  private async handleUserCreated(userId: string, emails: string[]): Promise<void> {
    const existing = await this.usersService.findOne({ id: userId });
    if (existing) return;

    // Check if any of the user's emails are in the driver allowlist
    let isAllowedDriver = false;
    for (const email of emails) {
      const allowed = await this.allowedDriversService.findByEmail(email);
      if (allowed) {
        isAllowedDriver = true;
        break;
      }
    }

    await this.usersService.create({
      id: userId,
      tags: isAllowedDriver ? ['default', 'driver'] : ['default'],
    });

    const suffix = isAllowedDriver ? ' (auto-tagged as driver)' : '';
    this.logger.log(`Created user ${userId} via webhook${suffix}`);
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
