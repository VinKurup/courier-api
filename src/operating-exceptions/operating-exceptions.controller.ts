import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import {
  OperatingExceptionsComposerService,
  type ComposerResult,
} from './operating-exceptions-composer.service';
import { ComposeExceptionDto } from './dto/compose-exception.dto';
import { ConfirmExceptionDraftDto } from './dto/confirm-exception-draft.dto';

@ApiTags('operating-exceptions')
@Controller('operating-exceptions')
@Roles('org:admin')
export class OperatingExceptionsController {
  constructor(private readonly composerService: OperatingExceptionsComposerService) {}

  /**
   * Magic composer for operating-hour exceptions (holidays, special closures,
   * early closes). Mirrors the promo composer: one LLM call produces a draft,
   * the dashboard renders a confirm card, the operator activates.
   */
  @Post('compose')
  @HttpCode(200)
  @ApiOperation({ summary: 'Compose an operating-exception draft from a plain-English prompt' })
  compose(@Req() req: Request, @Body() dto: ComposeExceptionDto): Promise<ComposerResult> {
    return this.composerService.compose(req.organization!.id, {
      restaurantId: dto.restaurantId,
      prompt: dto.prompt,
      priorDraftId: dto.priorDraftId,
    });
  }

  /** Confirm a staged draft. The body carries only the draftId. */
  @Post('confirm')
  @HttpCode(201)
  @ApiOperation({ summary: 'Confirm and write an operating-exception draft' })
  confirm(@Req() req: Request, @Body() dto: ConfirmExceptionDraftDto) {
    return this.composerService.confirmDraft(dto.draftId, req.organization!.id);
  }
}
