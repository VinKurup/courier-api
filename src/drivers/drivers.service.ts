import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Driver, DriverStatus } from 'src/generated/prisma/client';

@Injectable()
export class DriversService {
  constructor(private prisma: PrismaService) {}

  async create(userId: string, phone: string): Promise<Driver> {
    return this.prisma.driver.create({
      data: { userId, phone },
    });
  }

  async findByUserId(userId: string): Promise<Driver | null> {
    return this.prisma.driver.findUnique({ where: { userId } });
  }

  async findOnlineDrivers(): Promise<Driver[]> {
    return this.prisma.driver.findMany({
      where: { status: DriverStatus.ONLINE },
    });
  }

  async setStatus(userId: string, status: DriverStatus): Promise<Driver> {
    return this.prisma.driver.update({
      where: { userId },
      data: { status },
    });
  }

  async updateLocation(userId: string, lat: number, lng: number): Promise<Driver> {
    return this.prisma.driver.update({
      where: { userId },
      data: {
        lastLat: lat,
        lastLng: lng,
        lastLocationAt: new Date(),
      },
    });
  }
}
