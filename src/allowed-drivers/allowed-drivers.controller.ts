import { Controller, Get, Post, Delete, Body, Param, ConflictException, NotFoundException } from '@nestjs/common';
import { Tags } from 'src/auth/tags.decorator';
import { AllowedDriversService } from './allowed-drivers.service';
import { AddAllowedDriverDto } from './dto/add-allowed-driver.dto';

@Controller('allowed-drivers')
@Tags('power')
export class AllowedDriversController {
  constructor(private readonly allowedDriversService: AllowedDriversService) {}

  @Post()
  async add(@Body() dto: AddAllowedDriverDto) {
    const existing = await this.allowedDriversService.findByEmail(dto.email);
    if (existing) throw new ConflictException('Email already in allowlist');
    return this.allowedDriversService.create(dto.email);
  }

  @Get()
  async list() {
    return this.allowedDriversService.findAll();
  }

  @Delete(':email')
  async remove(@Param('email') email: string) {
    const existing = await this.allowedDriversService.findByEmail(email);
    if (!existing) throw new NotFoundException('Email not in allowlist');
    return this.allowedDriversService.remove(email);
  }
}
