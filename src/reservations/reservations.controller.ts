import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Patch,
  Delete,
  Req,
  Query,
} from '@nestjs/common';
import type { Request } from 'express';
import { ReservationStatus, ReservationSource } from 'src/generated/prisma/client';
import { ReservationsService } from './reservations.service';
import { CreateReservationDto } from './dto/create-reservation.dto';
import { UpdateReservationDto } from './dto/update-reservation.dto';

@Controller()
export class ReservationsController {
  constructor(private readonly reservations: ReservationsService) {}

  // Operator: list reservations for a restaurant, optionally filtered by
  // YYYY-MM-DD date range and/or status. Org scoping enforced in the service.
  @Get('restaurants/:restaurantId/reservations')
  async list(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('status') status?: ReservationStatus,
  ) {
    return this.reservations.listByRestaurant(restaurantId, req.organization!.id, {
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      status,
    });
  }

  // Operator: manual entry (call-in, walk-in confirmation).
  @Post('restaurants/:restaurantId/reservations')
  create(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Body() dto: CreateReservationDto,
  ) {
    return this.reservations.create(restaurantId, dto, ReservationSource.STAFF, {
      enforceAcceptsReservations: false,
      expectedOrganizationId: req.organization!.id,
    });
  }

  @Get('reservations/:id')
  findOne(@Req() req: Request, @Param('id') id: string) {
    return this.reservations.findOne(id, req.organization!.id);
  }

  @Patch('reservations/:id')
  update(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() dto: UpdateReservationDto,
  ) {
    return this.reservations.update(id, req.organization!.id, dto);
  }

  @Delete('reservations/:id')
  cancel(@Req() req: Request, @Param('id') id: string, @Body() body: { reason?: string } = {}) {
    return this.reservations.cancel(id, req.organization!.id, body.reason);
  }

  // Customer-history view: lists reservations attached to a Customer row.
  // Used by the Customer detail page on the dashboard alongside orders.
  @Get('customers/:customerId/reservations')
  listByCustomer(@Req() req: Request, @Param('customerId') customerId: string) {
    return this.reservations.listByCustomer(customerId, req.organization!.id);
  }
}
