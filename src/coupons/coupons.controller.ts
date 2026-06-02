import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { CouponsService, type CouponDraft } from './coupons.service';
import { CouponComposerService, type ComposerResult } from './coupon-composer.service';
import { ConfirmCouponDraftDto } from './dto/confirm-coupon-draft.dto';
import { ComposeCouponDto } from './dto/compose-coupon.dto';
import { CouponEntity } from './entities/coupon.entity';

@ApiTags('coupons')
@Controller('coupons')
@Roles('org:admin')
export class CouponsController {
  constructor(
    private readonly couponsService: CouponsService,
    private readonly composerService: CouponComposerService,
  ) {}

  /** List all coupons for the organization, active first. */
  @Get()
  @ApiOperation({ summary: 'List coupons for the active organization (admin only)' })
  list(@Req() req: Request): Promise<CouponEntity[]> {
    return this.couponsService.list(req.organization!.id) as unknown as Promise<CouponEntity[]>;
  }

  /** Flip the isActive flag on a coupon. */
  @Patch(':id/toggle')
  @HttpCode(200)
  @ApiOperation({ summary: 'Toggle a coupon between active and inactive' })
  toggle(@Req() req: Request, @Param('id') id: string): Promise<CouponEntity> {
    return this.couponsService.toggle(id, req.organization!.id) as unknown as Promise<CouponEntity>;
  }

  /** Hard-delete a coupon. CouponUsage rows cascade. */
  @Delete(':id')
  @ApiOperation({ summary: 'Delete a coupon' })
  remove(@Req() req: Request, @Param('id') id: string): Promise<CouponEntity> {
    return this.couponsService.delete(id, req.organization!.id) as unknown as Promise<CouponEntity>;
  }

  /**
   * Snapshot an existing coupon into an editable draft (carries
   * updateOfCouponId). The composer loads this as a prior draft so the operator
   * can describe just the change and confirm an update in place.
   */
  @Post(':id/draft')
  @HttpCode(200)
  @ApiOperation({ summary: 'Snapshot an existing coupon into an editable draft' })
  seedDraft(@Req() req: Request, @Param('id') id: string): Promise<CouponDraft> {
    return this.couponsService.seedDraftFromCoupon(id, req.organization!.id);
  }

  /**
   * Magic composer — single structured-output LLM call that produces a draft
   * directly from a plain-English prompt. No tool loop, no streaming. Returns
   * a draft that the operator must explicitly Confirm via /confirm.
   *
   * Returns { ok: true, draft } on success, or { ok: false, error, suggestions }
   * if the prompt couldn't be turned into a valid promo.
   */
  @Post('compose')
  @HttpCode(200)
  @ApiOperation({ summary: 'Compose a coupon draft from a plain-English prompt' })
  compose(@Req() req: Request, @Body() dto: ComposeCouponDto): Promise<ComposerResult> {
    return this.composerService.compose(req.organization!.id, {
      prompt: dto.prompt,
      priorDraftId: dto.priorDraftId,
    });
  }

  /**
   * Confirm a draft staged by the composer or the agent. Looks up the cached
   * draft server-side and writes it. Body carries only the draftId so the
   * operator's confirm cannot tamper with field values, and neither the
   * composer nor the agent can edit between preview and write.
   */
  @Post('confirm')
  @HttpCode(201)
  @ApiOperation({ summary: 'Confirm and write a coupon draft' })
  confirm(@Req() req: Request, @Body() dto: ConfirmCouponDraftDto): Promise<CouponEntity> {
    return this.couponsService.confirmDraft(dto.draftId, req.organization!.id) as unknown as Promise<CouponEntity>;
  }
}
