import { Module } from '@nestjs/common';
import { McpService } from './mcp.service';
import { McpController } from './mcp.controller';
import { FeedbackModule } from '../feedback/feedback.module';
import { PrismaModule } from '../prisma/prisma.module';
import { DispatchModule } from '../dispatch/dispatch.module';
import { UploadsModule } from '../uploads/uploads.module';
import { IngestionModule } from '../storefronts/ingestion/ingestion.module';
import { StorefrontsModule } from '../storefronts/storefronts.module';
import { CouponsModule } from '../coupons/coupons.module';
import { MenuIngestionModule } from '../menu-ingestion/menu-ingestion.module';
import { MenuChangeSetModule } from '../menu/menu-change-set.module';

@Module({
  imports: [
    FeedbackModule,
    PrismaModule,
    DispatchModule,
    UploadsModule,
    IngestionModule,
    StorefrontsModule,
    CouponsModule,
    MenuIngestionModule,
    MenuChangeSetModule,
  ],
  controllers: [McpController],
  providers: [McpService],
  exports: [McpService],
})
export class McpModule {}
