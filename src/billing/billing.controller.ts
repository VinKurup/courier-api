import { Body, Controller, Get, Post, Req } from '@nestjs/common';
import { IsIn, IsString, IsUrl } from 'class-validator';
import type { Request } from 'express';
import { Roles } from 'src/auth/roles.decorator';
import { BillingService } from './billing.service';

class CreateCheckoutDto {
  @IsString()
  @IsIn(['base_monthly', 'base_yearly'])
  lookupKey!: 'base_monthly' | 'base_yearly';

  @IsUrl({ require_tld: false })
  successUrl!: string;

  @IsUrl({ require_tld: false })
  cancelUrl!: string;
}

class CreatePortalDto {
  @IsUrl({ require_tld: false })
  returnUrl!: string;
}

@Controller('billing')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get('subscription')
  @Roles('org:admin')
  async getSubscription(@Req() req: Request) {
    const sub = await this.billing.getSubscription(req.organization!.id);
    return { subscription: sub };
  }

  @Post('checkout')
  @Roles('org:admin')
  async createCheckout(@Req() req: Request, @Body() dto: CreateCheckoutDto) {
    return this.billing.createCheckoutSession({
      orgId: req.organization!.id,
      lookupKey: dto.lookupKey,
      successUrl: dto.successUrl,
      cancelUrl: dto.cancelUrl,
    });
  }

  @Post('portal')
  @Roles('org:admin')
  async createPortal(@Req() req: Request, @Body() dto: CreatePortalDto) {
    return this.billing.createPortalSession({
      orgId: req.organization!.id,
      returnUrl: dto.returnUrl,
    });
  }
}
