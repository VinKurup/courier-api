import { BadRequestException, Body, Controller, Get, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { IsIn, IsString } from 'class-validator';
import { BridgedShopperAuth } from 'src/auth/bridged-shopper-auth.decorator';
import { ShopperService } from './shopper.service';

class MarketingOptInDto {
  @IsString()
  @IsIn(['post-signin', 'profile'])
  source: 'post-signin' | 'profile';
}

/**
 * Storefront-side shopper actions authenticated via the bridge cookie
 * (set after Clerk handoff redemption). Distinct from ShopperController which
 * is bearer-token-authed for primary-host callers.
 */
@Controller('shopper')
export class ShopperBridgedController {
  constructor(private readonly shopper: ShopperService) {}

  /**
   * Bind the bridge-authed shopper's marketing consent for THIS storefront's
   * org. Source records where the click happened — drives reporting and
   * compliance audit. Email + name come from Clerk, not the request body,
   * so a malicious caller can't sign somebody else up.
   */
  @Post('marketing-opt-in')
  @BridgedShopperAuth()
  async optIn(@Req() req: Request, @Body() dto: MarketingOptInDto) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.setMarketingOptIn(session.shopperId, session.organizationId, dto.source);
  }

  /**
   * Whether to show the post-signin opt-in banner. The storefront calls this
   * once after handoff redemption — false + no row = ask them.
   */
  @Get('marketing-opt-in')
  @BridgedShopperAuth()
  async status(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.getMarketingOptInStatus(session.shopperId, session.organizationId);
  }
}
