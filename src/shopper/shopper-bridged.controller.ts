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

  /**
   * The shopper's loyalty balance at THIS storefront's org. Scoped to the
   * bridge session's org so a tenant-scoped cookie can't read balances at other
   * restaurants. Returns 0 or 1 rows; the storefront treats absence as 0.
   * The bearer-authed ShopperController.loyalty serves primary-host callers.
   * Path is distinct from that controller's `loyalty` to avoid a route clash
   * (both share the `shopper` prefix).
   */
  @Get('loyalty-balance')
  @BridgedShopperAuth()
  async loyalty(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.getLoyaltyForOrg(session.shopperId, session.organizationId);
  }

  /**
   * Redeemable rewards for THIS storefront's org, with the shopper's balance and
   * an affordability flag per reward. Feeds the checkout reward picker. Scoped
   * to the bridge session's org like loyalty-balance.
   */
  @Get('loyalty-rewards')
  @BridgedShopperAuth()
  async loyaltyRewards(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.getRedeemableRewardsForOrg(session.shopperId, session.organizationId);
  }

  /**
   * The signed-in shopper's Clerk profile (email + name), so the storefront can
   * show who they're signed in as and pre-fill checkout. The bridge cookie
   * carries no profile, and the bearer `/v1/shopper/me` is unreachable from a
   * tenant page — this is the cookie-authed equivalent.
   */
  @Get('profile')
  @BridgedShopperAuth()
  async profile(@Req() req: Request) {
    const session = req.bridgeSession;
    if (!session) throw new BadRequestException('No bridge session');
    return this.shopper.getProfile(session.shopperId);
  }
}
