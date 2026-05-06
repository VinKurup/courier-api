import { Controller, Get, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ShopperAuth } from 'src/auth/shopper-auth.decorator';
import { ShopperService } from './shopper.service';

@Controller('shopper')
@ShopperAuth()
export class ShopperController {
  constructor(private readonly shopperService: ShopperService) {}

  /** Shopper profile (Clerk-backed) + per-store summary derived from Customer rows. */
  @Get('me')
  async me(@Req() req: Request) {
    const [profile, loyalty] = await Promise.all([
      this.shopperService.getProfile(req.shopper!.id),
      this.shopperService.getLoyalty(req.shopper!.id),
    ]);
    return { ...profile, loyalty };
  }

  /** All orders this shopper has placed, across every restaurant. */
  @Get('orders')
  orders(@Req() req: Request) {
    return this.shopperService.getOrders(req.shopper!.id);
  }

  /** Per-restaurant loyalty balances. */
  @Get('loyalty')
  loyalty(@Req() req: Request) {
    return this.shopperService.getLoyalty(req.shopper!.id);
  }
}
