import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { CouponsService } from './coupons.service';
import { CouponComposerService } from './coupon-composer.service';
import { CouponsController } from './coupons.controller';

@Module({
  imports: [PrismaModule],
  controllers: [CouponsController],
  providers: [CouponsService, CouponComposerService],
  exports: [CouponsService],
})
export class CouponsModule {}
