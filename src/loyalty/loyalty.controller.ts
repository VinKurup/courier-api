import { Body, Controller, Get, HttpCode, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { LoyaltyService } from './loyalty.service';
import { LoyaltyComposerService, type ComposerResult } from './loyalty-composer.service';
import { UpdateLoyaltyProgramDto } from './dto/update-program.dto';
import { ComposeLoyaltyDto } from './dto/compose-loyalty.dto';
import { ConfirmLoyaltyDraftDto } from './dto/confirm-loyalty-draft.dto';
import type { LoyaltyProgram } from 'src/generated/prisma/client';

@ApiTags('loyalty')
@Controller('loyalty')
@Roles('org:admin')
export class LoyaltyController {
  constructor(
    private readonly loyalty: LoyaltyService,
    private readonly composer: LoyaltyComposerService,
  ) {}

  @Get('program')
  @ApiOperation({ summary: 'Get loyalty program config for the active organization' })
  getProgram(@Req() req: Request): Promise<LoyaltyProgram> {
    return this.loyalty.getProgram(req.organization!.id);
  }

  @Put('program')
  @ApiOperation({ summary: 'Update loyalty program config' })
  updateProgram(
    @Req() req: Request,
    @Body() dto: UpdateLoyaltyProgramDto,
  ): Promise<LoyaltyProgram> {
    return this.loyalty.updateProgram(req.organization!.id, dto);
  }

  /**
   * Magic composer: plain-English prompt → complete program draft. The draft
   * is staged in cache and returned with a draftId; the operator confirms
   * via /confirm to write it. The composer never writes directly.
   */
  @Post('compose')
  @HttpCode(200)
  @ApiOperation({ summary: 'Compose a loyalty program draft from a plain-English prompt' })
  compose(@Req() req: Request, @Body() dto: ComposeLoyaltyDto): Promise<ComposerResult> {
    return this.composer.compose(req.organization!.id, { prompt: dto.prompt });
  }

  /** Apply a draft staged by the composer. Body carries only the draftId. */
  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm and apply a loyalty program draft' })
  confirm(@Req() req: Request, @Body() dto: ConfirmLoyaltyDraftDto): Promise<LoyaltyProgram> {
    return this.loyalty.confirmDraft(dto.draftId, req.organization!.id);
  }
}
