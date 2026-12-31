import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, UseFilters, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from 'src/auth/public.decorator';
import { PosReceivedDto, PosStatusDto } from './dto/pos-order.dto';
import { PosOrderingDto, PosStockDto } from './dto/pos-stock.dto';
import { PosExceptionFilter } from './pos-exception.filter';
import { PosGuard } from './pos.guard';
import { PosMenuService } from './pos-menu.service';
import { PosService } from './pos.service';

/** API for a restaurant's own point of sale. @Public skips operator auth; PosGuard checks the key. */
@Controller('pos')
@Public()
// Counted per key, not per IP: one POS server may poll for many restaurants.
@Throttle({ default: { getTracker: (req) => req.headers.authorization ?? req.ip } })
@UseGuards(PosGuard)
@UseFilters(PosExceptionFilter)
export class PosController {
  constructor(
    private readonly pos: PosService,
    private readonly menu: PosMenuService,
  ) {}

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

  /** The whole menu. The service checks it, to answer with the path of everything that is wrong. */
  @Put('menu')
  replaceMenu(@Req() req: Request, @Body() body: unknown) {
    return this.menu.replaceMenu(req.posRestaurantId!, body);
  }

  /** Everything that is out of stock now. What isn't listed is in stock. */
  @Put('stock')
  replaceStock(@Req() req: Request, @Body() dto: PosStockDto) {
    return this.menu.replaceStock(req.posRestaurantId!, dto);
  }

  @Put('ordering')
  setOrdering(@Req() req: Request, @Body() dto: PosOrderingDto) {
    return this.menu.setOrdering(req.posRestaurantId!, dto);
  }
}
