import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { CouponsService } from './coupons.service';
import { CouponComposerService } from './coupon-composer.service';
import { CouponRedemptionService } from './coupon-redemption.service';
import { CouponsController } from './coupons.controller';
import { PublicCouponsController } from './public-coupons.controller';

@Module({
  imports: [PrismaModule],
  controllers: [CouponsController, PublicCouponsController],
  providers: [CouponsService, CouponComposerService, CouponRedemptionService],
  exports: [CouponsService, CouponRedemptionService],
})
export class CouponsModule {}
