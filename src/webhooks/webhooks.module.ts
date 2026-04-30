import { Module } from '@nestjs/common';
import { UsersModule } from 'src/users/users.module';
import { OrganizationsModule } from 'src/organizations/organizations.module';
import { AllowedDriversModule } from 'src/allowed-drivers/allowed-drivers.module';
import { DoorDashModule } from 'src/doordash/doordash.module';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [UsersModule, OrganizationsModule, AllowedDriversModule, DoorDashModule],
  controllers: [WebhooksController],
})
export class WebhooksModule {}
