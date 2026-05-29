import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { NewsletterComposerService, type NewsletterComposerResult } from './newsletter-composer.service';
import { NewslettersService } from './newsletters.service';
import { ComposeNewsletterDto } from './dto/compose-newsletter.dto';
import { SendNewsletterDto } from './dto/send-newsletter.dto';

@ApiTags('newsletters')
@Controller('newsletters')
@Roles('org:admin')
export class NewslettersController {
  constructor(
    private readonly composer: NewsletterComposerService,
    private readonly newsletters: NewslettersService,
  ) {}

  /**
   * Compose mode — one structured-output LLM call producing a draft directly
   * from the operator's plain-English prompt. Returns a Redis-cached draft;
   * nothing is sent until the operator hits /send with the draftId.
   */
  @Post('compose')
  @HttpCode(200)
  @ApiOperation({ summary: 'Compose a newsletter draft from a plain-English prompt' })
  compose(@Req() req: Request, @Body() dto: ComposeNewsletterDto): Promise<NewsletterComposerResult> {
    return this.composer.compose(req.organization!.id, {
      prompt: dto.prompt,
      priorDraftId: dto.priorDraftId,
    });
  }

  /**
   * Confirm a draft and fan out one send job per opted-in recipient.
   * Body carries only the draftId — operator cannot tamper with subject/body
   * after preview, and the composer can't sneak edits in.
   */
  @Post('send')
  @HttpCode(202)
  @ApiOperation({ summary: 'Confirm a newsletter draft and send to all eligible subscribers' })
  send(
    @Req() req: Request,
    @Body() dto: SendNewsletterDto,
  ): Promise<{ newsletterId: string; recipientCount: number }> {
    return this.newsletters.confirmAndSend(req.organization!.id, dto.draftId);
  }

  /** Subscriber count for the "Send to N subscribers" button. */
  @Get('audience-count')
  @ApiOperation({ summary: 'Count of customers who can receive newsletters right now' })
  async audienceCount(@Req() req: Request): Promise<{ count: number }> {
    const count = await this.newsletters.audienceCount(req.organization!.id);
    return { count };
  }

  /** Past sends with per-send success/bounce counts. */
  @Get()
  @ApiOperation({ summary: 'List past newsletters for the active organization' })
  list(@Req() req: Request) {
    return this.newsletters.list(req.organization!.id);
  }
}
