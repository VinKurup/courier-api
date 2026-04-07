import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Req,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Prisma } from 'src/generated/prisma/client';
import { ConnectionsService } from './connections.service';
import { CreateConnectionDto } from './dto/create-connection.dto';
import { UpdateConnectionDto } from './dto/update-connection.dto';
import { Connection, ConfigSchema, TestConnectionResult } from './entities/connection.entity';
import { RestaurantsService } from 'src/restaurants/restaurants.service';
import { Roles } from 'src/auth/roles.decorator';
import { Public } from 'src/auth/public.decorator';

@Controller('connections')
export class ConnectionsController {
  constructor(
    private readonly connectionsService: ConnectionsService,
    private readonly restaurantsService: RestaurantsService,
  ) {}

  // ============ Type Introspection ============

  @Get('types')
  @Public()
  @ApiOperation({ summary: 'List available connection types' })
  @ApiResponse({ status: 200, type: [ConfigSchema] })
  getTypes(): ConfigSchema[] {
    return this.connectionsService.getConnectionTypes() as unknown as ConfigSchema[];
  }

  @Get('types/:type')
  @Public()
  @ApiOperation({ summary: 'Get config schema for a connection type' })
  @ApiResponse({ status: 200, type: ConfigSchema })
  getType(@Param('type') type: string): ConfigSchema {
    const schema = this.connectionsService.getConnectionTypeSchema(type);
    if (!schema) {
      throw new BadRequestException(`Unknown connection type: ${type}`);
    }
    return schema as unknown as ConfigSchema;
  }

  // ============ CRUD ============

  @Post()
  @Roles('org:admin')
  @ApiResponse({ status: 201, type: Connection })
  async create(@Req() req: Request, @Body() dto: CreateConnectionDto): Promise<Connection> {
    if (dto.config) {
      const validation = this.connectionsService.validateConfig(dto.type, dto.config);
      if (!validation.valid) {
        throw new BadRequestException(validation.errors);
      }
    }
    const restaurant = await this.restaurantsService.findOne(dto.restaurantId, req.organization!.id);
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.connectionsService.create(dto.restaurantId, dto) as unknown as Promise<Connection>;
  }

  @Get()
  @ApiResponse({ status: 200, type: [Connection] })
  findAll(@Req() req: Request): Promise<Connection[]> {
    return this.connectionsService.findAllByOrg(req.organization!.id) as unknown as Promise<Connection[]>;
  }

  @Get(':id')
  @ApiResponse({ status: 200, type: Connection })
  async findOne(@Req() req: Request, @Param('id') id: string): Promise<Connection> {
    return this.connectionsService.findOneByOrgOrFail(id, req.organization!.id) as unknown as Promise<Connection>;
  }

  @Patch(':id')
  @Roles('org:admin')
  @ApiResponse({ status: 200, type: Connection })
  async update(@Req() req: Request, @Param('id') id: string, @Body() dto: UpdateConnectionDto): Promise<Connection> {
    await this.connectionsService.findOneByOrgOrFail(id, req.organization!.id);
    if (dto.config && dto.type) {
      const validation = this.connectionsService.validateConfig(dto.type, dto.config);
      if (!validation.valid) {
        throw new BadRequestException(validation.errors);
      }
    }
    return this.connectionsService.update(id, dto as Prisma.ConnectionUpdateInput) as unknown as Promise<Connection>;
  }

  @Delete(':id')
  @Roles('org:admin')
  @ApiResponse({ status: 200, type: Connection })
  async remove(@Req() req: Request, @Param('id') id: string): Promise<Connection> {
    await this.connectionsService.findOneByOrgOrFail(id, req.organization!.id);
    return this.connectionsService.remove(id) as unknown as Promise<Connection>;
  }

  // ============ Actions ============

  @Post(':id/test')
  @Roles('org:admin')
  @ApiOperation({ summary: 'Test connection credentials' })
  @ApiResponse({ status: 200, type: TestConnectionResult })
  async test(@Req() req: Request, @Param('id') id: string): Promise<TestConnectionResult> {
    await this.connectionsService.findOneByOrgOrFail(id, req.organization!.id);
    return this.connectionsService.testConnection(id);
  }

  @Post(':id/sync')
  @Roles('org:admin')
  @Throttle({ default: { ttl: 120_000, limit: 1 } })
  @ApiOperation({ summary: 'Trigger a manual data sync' })
  async sync(@Req() req: Request, @Param('id') id: string): Promise<{ status: string }> {
    await this.connectionsService.findOneByOrgOrFail(id, req.organization!.id);
    const queued = await this.connectionsService.enqueueSync(id);
    return { status: queued ? 'syncing' : 'already_syncing' };
  }
}
