import { IsArray, IsNotEmpty, IsNumber, IsOptional, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class ValidateCouponItemDto {
  @IsString()
  @IsOptional()
  menuItemId?: string;

  @IsNumber()
  quantity: number;

  @IsNumber()
  unitPriceInCents: number;
}

export class ValidateCouponDto {
  @IsString()
  @IsNotEmpty()
  restaurantId: string;

  @IsString()
  @IsNotEmpty()
  code: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ValidateCouponItemDto)
  items: ValidateCouponItemDto[];

  @IsNumber()
  subtotalInCents: number;
}
