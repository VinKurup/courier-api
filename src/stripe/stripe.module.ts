import { Global, Module, Logger } from '@nestjs/common';
import Stripe from 'stripe';

export const STRIPE_CLIENT = Symbol('STRIPE_CLIENT');

@Global()
@Module({
  providers: [
    {
      provide: STRIPE_CLIENT,
      useFactory: () => {
        const key = process.env.STRIPE_SECRET_KEY;
        if (!key) {
          new Logger('StripeModule').warn(
            'STRIPE_SECRET_KEY not set — Stripe calls will fail at runtime.',
          );
          return new Proxy({} as Stripe, {
            get() {
              throw new Error('Stripe is not configured: missing STRIPE_SECRET_KEY');
            },
          });
        }
        return new Stripe(key);
      },
    },
  ],
  exports: [STRIPE_CLIENT],
})
export class StripeModule {}
