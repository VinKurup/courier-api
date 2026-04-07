import {
  Controller,
  Get,
  Post,
  Body,
  Req,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Tags } from 'src/auth/tags.decorator';
import { DriversService } from './drivers.service';
import { RegisterDriverDto } from './dto/register-driver.dto';
import { UpdateLocationDto } from './dto/update-location.dto';
import { UpdateStatusDto } from './dto/update-status.dto';

@Controller('drivers')
export class DriversController {
  constructor(private readonly driversService: DriversService) {}

  /** Register the current user as a driver (power users only) */
  @Post('register')
  @Tags('power')
  async register(@Req() req: Request, @Body() dto: RegisterDriverDto) {
    const existing = await this.driversService.findByUserId(req.user!.id);
    if (existing) throw new ConflictException('Driver profile already exists');
    return this.driversService.create(req.user!.id, dto.phone);
  }

  /** Get the current driver's profile */
  @Get('me')
  async me(@Req() req: Request) {
    const driver = await this.driversService.findByUserId(req.user!.id);
    if (!driver) throw new NotFoundException('No driver profile found');
    return driver;
  }

  /** Update driver location (called every 5-10s from the mobile app) */
  @Post('location')
  async updateLocation(@Req() req: Request, @Body() dto: UpdateLocationDto) {
    const driver = await this.driversService.findByUserId(req.user!.id);
    if (!driver) throw new NotFoundException('No driver profile found');
    return this.driversService.updateLocation(req.user!.id, dto.lat, dto.lng);
  }

  /** Toggle driver status (ONLINE/OFFLINE) */
  @Post('status')
  async updateStatus(@Req() req: Request, @Body() dto: UpdateStatusDto) {
    const driver = await this.driversService.findByUserId(req.user!.id);
    if (!driver) throw new NotFoundException('No driver profile found');
    return this.driversService.setStatus(req.user!.id, dto.status);
  }
}
