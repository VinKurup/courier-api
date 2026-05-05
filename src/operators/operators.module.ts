import { Module } from '@nestjs/common';
import { OperatorsService } from './operators.service';
import { OperatorsController } from './operators.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { OperatorsGateway } from './operators.gateway';

@Module({
  imports: [PrismaModule],
  controllers: [OperatorsController],
  providers: [OperatorsGateway, OperatorsService],
  exports: [OperatorsService],
})
export class OperatorsModule {}
