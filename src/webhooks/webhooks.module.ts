import { Module } from '@nestjs/common';
import { OperatorsModule } from 'src/operators/operators.module';
import { OrganizationsModule } from 'src/organizations/organizations.module';
import { DoorDashModule } from 'src/doordash/doordash.module';
import { UberDirectModule } from 'src/uber-direct/uber-direct.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AuthModule } from 'src/auth/auth.module';
import { BillingModule } from 'src/billing/billing.module';
import { PaymentsModule } from 'src/payments/payments.module';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [
    OperatorsModule,
    OrganizationsModule,
    DoorDashModule,
    UberDirectModule,
    PrismaModule,
    AuthModule,
    BillingModule,
    PaymentsModule,
  ],
  controllers: [WebhooksController],
})
export class WebhooksModule {}
