import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { MenuChangeSetService } from './menu-change-set.service';
import { MenuChangeSetController } from './menu-change-set.controller';

@Module({
  imports: [PrismaModule],
  controllers: [MenuChangeSetController],
  providers: [MenuChangeSetService],
  exports: [MenuChangeSetService],
})
export class MenuChangeSetModule {}
