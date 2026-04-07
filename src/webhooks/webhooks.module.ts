import { Module } from '@nestjs/common';
import { UsersModule } from 'src/users/users.module';
import { OrganizationsModule } from 'src/organizations/organizations.module';
import { WebhooksController } from './webhooks.controller';

@Module({
  imports: [UsersModule, OrganizationsModule],
  controllers: [WebhooksController],
})
export class WebhooksModule {}
