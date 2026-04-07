import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateFeedbackDto } from './dto/create-feedback.dto';

@Injectable()
export class FeedbackService {
  constructor(private readonly prisma: PrismaService) {}

  async create(orgId: string, userId: string | null, dto: CreateFeedbackDto) {
    return this.prisma.platformFeedback.create({
      data: {
        type: dto.type,
        title: dto.title,
        description: dto.description,
        context: dto.context ?? null,
        orgId,
        userId,
        sessionId: dto.sessionId ?? null,
      },
    });
  }

  async list(orgId: string, type?: string) {
    return this.prisma.platformFeedback.findMany({
      where: { orgId, ...(type ? { type } : {}) },
      orderBy: { createdAt: 'desc' },
    });
  }
}
