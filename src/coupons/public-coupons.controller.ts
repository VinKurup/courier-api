import { Body, Controller, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from 'src/auth/public.decorator';
import { PrismaService } from 'src/prisma/prisma.service';
import { CouponRedemptionService, requiresSignIn } from './coupon-redemption.service';
import type { CouponCustomerEligibility } from './entities/coupon.entity';
import { ValidateCouponDto } from './dto/validate-coupon.dto';

@ApiTags('coupons')
@Controller('coupons')
export class PublicCouponsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redemption: CouponRedemptionService,
  ) {}

  /**
   * Storefront-facing preview of what a code will discount. No order is
   * created. Throws 400 with a human-readable message on any validation
   * failure (expired, min order, item-restricted, etc.) — the frontend shows
   * `error.message` directly.
   *
   * perCustomerLimit is not enforced here (customer identity isn't known
   * until checkout). Final validation at checkout will catch it. For the same
   * reason `requiresSignIn` is returned, not thrown: the storefront knows
   * whether the shopper is signed in and shows the error to guests.
   */
  @Post('validate')
  @Public()
  @HttpCode(200)
  @ApiOperation({ summary: 'Preview the discount a coupon code would apply' })
  async validate(@Body() dto: ValidateCouponDto) {
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: dto.restaurantId },
      select: { organizationId: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const { coupon, discountInCents, lineDiscountsInCents } = await this.redemption.quote({
      organizationId: restaurant.organizationId,
      code: dto.code,
      items: dto.items,
      subtotalInCents: dto.subtotalInCents,
    });

    return {
      code: coupon.code,
      discountInCents,
      // In the order of the items sent. The cart needs it to tax each dish at its own rate.
      lineDiscountsInCents,
      summary: this.describe(coupon, discountInCents),
      requiresSignIn: requiresSignIn(coupon.customerEligibility as CouponCustomerEligibility | null),
    };
  }

  private describe(coupon: { discountType: string; discountValue: number }, discountInCents: number): string {
    if (coupon.discountType === 'PERCENTAGE') {
      return `${coupon.discountValue}% off (–$${(discountInCents / 100).toFixed(2)})`;
    }
    if (coupon.discountType === 'FIXED_AMOUNT') {
      return `–$${(discountInCents / 100).toFixed(2)}`;
    }
    return `BOGO applied (–$${(discountInCents / 100).toFixed(2)})`;
  }
}
