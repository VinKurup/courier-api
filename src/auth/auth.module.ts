import { Module } from '@nestjs/common';
import { OperatorsModule } from 'src/operators/operators.module';
import { OrganizationsModule } from 'src/organizations/organizations.module';
import { ApiKeysModule } from 'src/api-keys/api-keys.module';
import { BillingModule } from 'src/billing/billing.module';
import { StorefrontsModule } from 'src/storefronts/storefronts.module';
import { AuthController } from './auth.controller';
import { ClerkProvider } from './clerk.provider';
import { APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth.guard';
import { RolesGuard } from './roles.guard';
import { TagsGuard } from './tags.guard';
import { PlansGuard } from './plans.guard';
import { ShopperAuthGuard } from './shopper-auth.guard';
import { BridgedShopperAuthGuard } from './bridged-shopper-auth.guard';
import { AuthService } from './auth.service';
import { ShopperBridgeService } from './shopper-bridge.service';
import { ShopperBridgeController } from './shopper-bridge.controller';

@Module({
  imports: [OperatorsModule, OrganizationsModule, ApiKeysModule, BillingModule, StorefrontsModule],
  providers: [
    ClerkProvider,
    AuthService,
    ShopperBridgeService,
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: ShopperAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: BridgedShopperAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_GUARD,
      useClass: TagsGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PlansGuard,
    },
  ],
  controllers: [AuthController, ShopperBridgeController],
  exports: [AuthService, ShopperBridgeService],
})
export class AuthModule {}
