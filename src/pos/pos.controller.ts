import { Body, Controller, Get, HttpCode, Param, Post, Req, UseFilters, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { PosReceivedDto, PosStatusDto } from './dto/pos-order.dto';
import { PosExceptionFilter } from './pos-exception.filter';
import { PosGuard } from './pos.guard';
import { PosService } from './pos.service';

/** API for a restaurant's own point of sale. @Public skips operator auth; PosGuard checks the key. */
@Controller('pos')
@Public()
// Counted per key, not per IP: one POS server may poll for many restaurants.
@Throttle({ default: { getTracker: (req) => req.headers.authorization ?? req.ip } })
@UseGuards(PosGuard)
@UseFilters(PosExceptionFilter)
export class PosController {
  constructor(private readonly pos: PosService) {}

  /** Orders and cancellations the POS hasn't confirmed yet. Polled every 5 seconds; also the POS's sign of life. */
  @Get('orders')
  getOrders(@Req() req: Request) {
    return this.pos.getOrders(req.posRestaurantId!);
  }

  /** The POS has saved this version of the order, so stop sending it. */
  @Post('orders/:id/received')
  @HttpCode(200)
  confirmReceived(@Req() req: Request, @Param('id') id: string, @Body() dto: PosReceivedDto) {
    return this.pos.confirmReceived(req.posRestaurantId!, id, dto.version);
  }

  @Post('orders/:id/status')
  @HttpCode(200)
  updateStatus(@Req() req: Request, @Param('id') id: string, @Body() dto: PosStatusDto) {
    return this.pos.updateStatus(req.posRestaurantId!, id, dto);
  }
}
