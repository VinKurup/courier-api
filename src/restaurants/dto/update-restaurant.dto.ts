import { PartialType } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { CreateRestaurantDto } from './create-restaurant.dto';

export class UpdateRestaurantDto extends PartialType(CreateRestaurantDto) {
  /** Send orders to the restaurant's point of sale instead of the dashboard. */
  @IsBoolean()
  @IsOptional()
  posEnabled?: boolean;
}
