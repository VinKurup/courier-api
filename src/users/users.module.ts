import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { PrismaModule } from 'src/prisma/prisma.module';
import { UsersGateway } from './users.gateway';

@Module({
  imports: [PrismaModule],
  controllers: [UsersController],
  providers: [UsersGateway, UsersService],
  exports: [UsersService],
})
export class UsersModule {}
