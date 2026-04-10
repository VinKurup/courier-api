import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { AllowedDriver } from 'src/generated/prisma/client';

@Injectable()
export class AllowedDriversService {
  constructor(private prisma: PrismaService) {}

  async create(email: string): Promise<AllowedDriver> {
    return this.prisma.allowedDriver.create({
      data: { email: email.toLowerCase() },
    });
  }

  async findByEmail(email: string): Promise<AllowedDriver | null> {
    return this.prisma.allowedDriver.findUnique({
      where: { email: email.toLowerCase() },
    });
  }

  async findAll(): Promise<AllowedDriver[]> {
    return this.prisma.allowedDriver.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async remove(email: string): Promise<AllowedDriver> {
    return this.prisma.allowedDriver.delete({
      where: { email: email.toLowerCase() },
    });
  }
}
