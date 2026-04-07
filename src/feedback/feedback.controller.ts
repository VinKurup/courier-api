import { Controller, Get, Post, Body, Req, Query } from '@nestjs/common';
import { ApiQuery } from '@nestjs/swagger';
import type { Request } from 'express';
import { Roles } from 'src/auth/roles.decorator';
import { FeedbackService } from './feedback.service';
import { CreateFeedbackDto } from './dto/create-feedback.dto';
import { PlatformFeedback } from './entities/platform-feedback.entity';

@Controller('feedback')
export class FeedbackController {
  constructor(private readonly feedbackService: FeedbackService) {}

  /** Submit platform feedback (bug or feature request) */
  @Post()
  async create(@Req() req: Request, @Body() dto: CreateFeedbackDto): Promise<PlatformFeedback> {
    return this.feedbackService.create(req.organization!.id, req.user!.id, dto) as unknown as Promise<PlatformFeedback>;
  }

  /** List platform feedback (admin only) */
  @Get()
  @Roles('org:admin')
  @ApiQuery({ name: 'type', required: false, enum: ['bug', 'feature_request'] })
  async list(@Req() req: Request, @Query('type') type?: string): Promise<PlatformFeedback[]> {
    return this.feedbackService.list(req.organization!.id, type) as unknown as Promise<PlatformFeedback[]>;
  }
}
