import { Controller, Get, NotFoundException, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { StorefrontsService } from './storefronts.service';
import { listFontCatalog } from './fonts/font-catalog';

@Controller('storefronts')
export class StorefrontsController {
  constructor(private readonly storefronts: StorefrontsService) {}

  /**
   * Public: the platform font palette — every family the storefront can
   * actually render, with its source (Google / Fontshare) and category. The
   * operator builder lists these as the "available fonts" an operator can pick
   * when their imported font isn't renderable. Static; safe to cache.
   */
  @Get('fonts')
  @Public()
  fonts() {
    return { fonts: listFontCatalog() };
  }

  /**
   * Public: resolve a storefront by its public hostname.
   *
   * Used by the customer-facing storefront-web app on every page load.
   * Returns storefront, the org's primary restaurant, and the menu in one shot.
   *
   * Prefers the explicit `?host=` query param; falls back to the request's
   * Host header so a client-side caller doesn't have to forward it.
   */
  @Get('by-host')
  @Public()
  async findByHost(@Req() req: Request, @Query('host') hostParam?: string) {
    const host = (hostParam ?? req.headers.host ?? '').toString();
    if (!host) throw new NotFoundException();
    const result = await this.storefronts.findByHost(host);
    if (!result) throw new NotFoundException();
    return result;
  }

  /**
   * Public-route, token-gated: resolve the draft storefront for the org
   * encoded in the preview token. Used by the operator dashboard's iframe
   * preview so the operator sees their unpublished draft on the tenant
   * subdomain (where dashboard auth cookies don't reach). The token is
   * minted by POST /v1/brand/storefront/preview-token (operator-auth) and
   * stored in cache with a short TTL.
   */
  @Get('preview')
  @Public()
  async preview(@Query('token') token?: string) {
    const orgId = await this.storefronts.resolvePreviewToken((token ?? '').toString());
    const result = await this.storefronts.getPreviewForOrg(orgId);
    if (!result) throw new NotFoundException();
    return result;
  }
}
