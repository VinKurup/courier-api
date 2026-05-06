import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { ShopperController } from './shopper.controller';
import { ShopperService } from './shopper.service';
import { ShopperClerkProvider } from './shopper-clerk.provider';

@Module({
  imports: [PrismaModule],
  controllers: [ShopperController],
  providers: [ShopperService, ShopperClerkProvider],
})
export class ShopperModule {}
