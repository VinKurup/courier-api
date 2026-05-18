import { Module } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PaymentsController } from './payments.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { DispatchModule } from 'src/dispatch/dispatch.module';
import { AuthModule } from 'src/auth/auth.module';

@Module({
  imports: [PrismaModule, DispatchModule, AuthModule],
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
