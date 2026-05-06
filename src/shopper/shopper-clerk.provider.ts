import { createClerkClient } from '@clerk/backend';
import { ConfigService } from '@nestjs/config';

export const SHOPPER_CLERK_CLIENT = 'ShopperClerkClient';

export const ShopperClerkProvider = {
  provide: SHOPPER_CLERK_CLIENT,
  useFactory: (configService: ConfigService) =>
    createClerkClient({
      publishableKey: configService.get('SHOPPER_CLERK_PUBLISHABLE_KEY'),
      secretKey: configService.get('SHOPPER_CLERK_SECRET_KEY'),
    }),
  inject: [ConfigService],
};

export type ShopperClerkClient = ReturnType<typeof createClerkClient>;
