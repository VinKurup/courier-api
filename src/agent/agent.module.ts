import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { McpModule } from '../mcp/mcp.module';
import { AgentService } from './agent.service';
import { AgentController } from './agent.controller';

@Module({
  imports: [PrismaModule, McpModule],
  controllers: [AgentController],
  providers: [AgentService],
})
export class AgentModule {}
