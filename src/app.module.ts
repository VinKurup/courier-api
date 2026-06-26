import { Module, ValidationPipe } from '@nestjs/common';
import { CacheModule } from '@nestjs/cache-manager';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import KeyvRedis from '@keyv/redis';
import { PrismaModule } from './prisma/prisma.module';
import { OperatorsModule } from './operators/operators.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { HealthModule } from './health/health.module';
import { AuthModule } from './auth/auth.module';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { SentryModule } from '@sentry/nestjs/setup';
import { SentryGlobalFilter } from '@sentry/nestjs/setup';
import { QueuesModule } from './queues/queues.module';
import { BillingModule } from './billing/billing.module';
import { RestaurantsModule } from './restaurants/restaurants.module';
import { StorefrontsModule } from './storefronts/storefronts.module';
import { StorefrontCacheModule } from './storefronts/storefront-cache.module';
import { UploadsModule } from './uploads/uploads.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { PaymentsModule } from './payments/payments.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { AgentModule } from './agent/agent.module';
import { McpModule } from './mcp/mcp.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { FeedbackModule } from './feedback/feedback.module';
import { DoorDashModule } from './doordash/doordash.module';
import { UberDirectModule } from './uber-direct/uber-direct.module';
import { ShopperModule } from './shopper/shopper.module';
import { ReviewsModule } from './reviews/reviews.module';
import { CouponsModule } from './coupons/coupons.module';
import { LoyaltyModule } from './loyalty/loyalty.module';
import { ReservationsModule } from './reservations/reservations.module';
import { OperatingExceptionsModule } from './operating-exceptions/operating-exceptions.module';
import { NotificationsModule } from './notifications/notifications.module';
import { NewslettersModule } from './newsletters/newsletters.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { StripeModule } from './stripe/stripe.module';
import { RealtimeModule } from './realtime/realtime.module';
import { SeoModule } from './seo/seo.module';
import { ContentModule } from './content/content.module';
import { AttributionModule } from './attribution/attribution.module';
import { HeartbeatModule } from './heartbeat/heartbeat.module';

@Module({
  imports: [
    SentryModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 100 }] }),
    CacheModule.registerAsync({
      isGlobal: true,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        stores: [new KeyvRedis(config.get<string>('CACHE_URL'))],
      }),
    }),
    PrismaModule,
    StripeModule,
    OperatorsModule,
    OrganizationsModule,
    HealthModule,
    AuthModule,
    QueuesModule,
    BillingModule,
    RestaurantsModule,
    StorefrontCacheModule,
    StorefrontsModule,
    UploadsModule,
    DispatchModule,
    DoorDashModule,
    UberDirectModule,
    PaymentsModule,
    ApiKeysModule,
    AgentModule,
    McpModule,
    WebhooksModule,
    FeedbackModule,
    ShopperModule,
    ReviewsModule,
    CouponsModule,
    LoyaltyModule,
    ReservationsModule,
    OperatingExceptionsModule,
    NotificationsModule,
    NewslettersModule,
    AnalyticsModule,
    RealtimeModule,
    SeoModule,
    ContentModule,
    AttributionModule,
    HeartbeatModule,
  ],
  providers: [
    {
      provide: APP_FILTER,
      useClass: SentryGlobalFilter,
    },
    {
      provide: APP_PIPE,
      useClass: ValidationPipe,
    },
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
