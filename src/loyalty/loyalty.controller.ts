import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { LoyaltyService } from './loyalty.service';
import { LoyaltyComposerService, type ComposerResult } from './loyalty-composer.service';
import { UpdateLoyaltyProgramDto } from './dto/update-program.dto';
import { ComposeLoyaltyDto } from './dto/compose-loyalty.dto';
import { ConfirmLoyaltyDraftDto } from './dto/confirm-loyalty-draft.dto';
import { UpdateLoyaltyRewardDto } from './dto/update-reward.dto';
import type { LoyaltyProgram, LoyaltyReward } from 'src/generated/prisma/client';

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
  updateProgram(@Req() req: Request, @Body() dto: UpdateLoyaltyProgramDto): Promise<LoyaltyProgram> {
    return this.loyalty.updateProgram(req.organization!.id, dto);
  }

  @Get('rewards')
  @ApiOperation({ summary: "List rewards in the active organization's catalog" })
  listRewards(@Req() req: Request): Promise<LoyaltyReward[]> {
    return this.loyalty.listRewards(req.organization!.id);
  }

  @Patch('rewards/:rewardId')
  @ApiOperation({ summary: 'Inline edit a reward (name, pointCost, isActive, sortOrder)' })
  updateReward(
    @Req() req: Request,
    @Param('rewardId') rewardId: string,
    @Body() dto: UpdateLoyaltyRewardDto,
  ): Promise<LoyaltyReward> {
    return this.loyalty.updateReward(req.organization!.id, rewardId, dto);
  }

  @Delete('rewards/:rewardId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a reward from the catalog' })
  async deleteReward(@Req() req: Request, @Param('rewardId') rewardId: string): Promise<void> {
    await this.loyalty.deleteReward(req.organization!.id, rewardId);
  }

  /**
   * Magic composer: plain-English prompt → complete program draft (settings
   * + reward catalog). The draft is staged in cache and returned with a
   * draftId; the operator confirms via /confirm to write it. The composer
   * never writes directly.
   */
  @Post('compose')
  @HttpCode(200)
  @ApiOperation({ summary: 'Compose a loyalty program draft from a plain-English prompt' })
  compose(@Req() req: Request, @Body() dto: ComposeLoyaltyDto): Promise<ComposerResult> {
    return this.composer.compose(req.organization!.id, {
      prompt: dto.prompt,
      priorDraftId: dto.priorDraftId,
    });
  }

  /** Apply a draft staged by the composer. Body carries only the draftId. */
  @Post('confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Confirm and apply a loyalty program draft' })
  confirm(@Req() req: Request, @Body() dto: ConfirmLoyaltyDraftDto): Promise<LoyaltyProgram> {
    return this.loyalty.confirmDraft(dto.draftId, req.organization!.id);
  }
}
