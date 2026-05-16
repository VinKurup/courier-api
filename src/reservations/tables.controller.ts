import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Patch,
  Delete,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { TablesService } from './tables.service';
import { CreateTableDto, UpdateTableDto } from './dto/create-table.dto';

@Controller()
export class TablesController {
  constructor(private readonly tables: TablesService) {}

  @Get('restaurants/:restaurantId/tables')
  list(@Req() req: Request, @Param('restaurantId') restaurantId: string) {
    return this.tables.listByRestaurant(restaurantId, req.organization!.id);
  }

  @Post('restaurants/:restaurantId/tables')
  create(
    @Req() req: Request,
    @Param('restaurantId') restaurantId: string,
    @Body() dto: CreateTableDto,
  ) {
    return this.tables.create(restaurantId, req.organization!.id, dto);
  }

  @Patch('tables/:id')
  update(@Req() req: Request, @Param('id') id: string, @Body() dto: UpdateTableDto) {
    return this.tables.update(id, req.organization!.id, dto);
  }

  // Soft-disable so reservations keep their FK; physical deletes break history.
  @Delete('tables/:id')
  deactivate(@Req() req: Request, @Param('id') id: string) {
    return this.tables.deactivate(id, req.organization!.id);
  }
}
