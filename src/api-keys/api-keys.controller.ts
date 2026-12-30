import { Controller, Get, Post, Delete, Param, Body, Req, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { ApiKeysService } from './api-keys.service';
import { ApiKey, ApiKeyCreated } from './entities/api-key.entity';
import { CreatePosKeyDto } from './dto/create-pos-key.dto';
import { Roles } from 'src/auth/roles.decorator';

@Controller('api-keys')
@Roles('org:admin')
export class ApiKeysController {
  constructor(private readonly apiKeysService: ApiKeysService) {}

  /** Create a new API key for the active organization */
  @Post()
  create(@Req() req: Request): Promise<ApiKeyCreated> {
    return this.apiKeysService.create(req.organization!.id, req.user!.id);
  }

  /** Create a key for one restaurant's point of sale */
  @Post('pos')
  createPosKey(@Req() req: Request, @Body() dto: CreatePosKeyDto): Promise<ApiKeyCreated> {
    return this.apiKeysService.createPosKey(req.organization!.id, req.user!.id, dto.restaurantId);
  }

  /** List all API keys for the active organization */
  @Get()
  findAll(@Req() req: Request): Promise<ApiKey[]> {
    return this.apiKeysService.findAll(req.organization!.id);
  }

  /** Delete an API key (must belong to the requesting org) */
  @Delete(':id')
  async remove(@Req() req: Request, @Param('id') id: string): Promise<ApiKey> {
    const key = await this.apiKeysService.findOne(id, req.organization!.id);
    if (!key) {
      throw new NotFoundException(`API key with id ${id} not found`);
    }
    return this.apiKeysService.remove({ id });
  }
}
