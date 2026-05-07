import {
  Controller,
  Get,
  NotFoundException,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { StorefrontsService } from './storefronts.service';

@Controller('storefronts')
export class StorefrontsController {
  constructor(private readonly storefronts: StorefrontsService) {}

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
}
