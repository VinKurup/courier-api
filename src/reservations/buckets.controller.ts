import { Controller, Get, Put, Patch, Post, Body, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Roles } from 'src/auth/roles.decorator';
import { BucketsService } from './buckets.service';
import { ReservationComposerService } from './reservation-composer.service';
import {
  ReplaceBucketsDto,
  UpdateReservationSettingsDto,
  ComposeReservationSettingsDto,
} from './dto/bucket.dto';

@Controller()
export class BucketsController {
  constructor(
    private readonly buckets: BucketsService,
    private readonly composer: ReservationComposerService,
  ) {}

  @Get('restaurants/:restaurantId/reservation-buckets')
  list(@Req() req: Request, @Param('restaurantId') restaurantId: string) {
    return this.buckets.list(restaurantId, req.organization!.id);
  }

  // PUT semantics — replace the entire bucket set so the operator never lands
  // in an overlapping / gap state while editing.
  @Put('restaurants/:restaurantId/reservation-buckets')
  @Roles('org:admin')
  replace(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Body() dto: ReplaceBucketsDto,
  ) {
    return this.buckets.replace(restaurantId, req.organization!.id, dto);
  }

  @Patch('restaurants/:restaurantId/reservation-settings')
  @Roles('org:admin')
  updateSettings(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Body() dto: UpdateReservationSettingsDto,
  ) {
    return this.buckets.updateSettings(restaurantId, req.organization!.id, dto);
  }

  // Magic composer: free-text → proposed settings JSON. Does NOT write to the
  // DB — the dashboard applies the proposal to the modal's form state and the
  // operator clicks Save (PUT reservation-buckets + PATCH reservation-settings).
  @Post('restaurants/:restaurantId/reservation-settings/compose')
  @Roles('org:admin')
  compose(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Body() dto: ComposeReservationSettingsDto,
  ) {
    return this.composer.compose(restaurantId, req.organization!.id, { prompt: dto.prompt });
  }
}
