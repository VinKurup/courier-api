import { Module } from '@nestjs/common';
import { OperatorsModule } from 'src/operators/operators.module';
import { OrganizationsModule } from 'src/organizations/organizations.module';
import { DoorDashModule } from 'src/doordash/doordash.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [OperatorsModule, OrganizationsModule, DoorDashModule, PrismaModule],
  controllers: [WebhooksController],
})
export class WebhooksModule {}
