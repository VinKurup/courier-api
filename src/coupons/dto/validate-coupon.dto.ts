import { IsArray, IsNotEmpty, IsNumber, IsOptional, IsString, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class ValidateCouponItemModifierDto {
  @IsNumber()
  priceInCents: number;

  @IsNumber()
  quantity: number;
}

export class ValidateCouponItemDto {
  @IsString()
  @IsOptional()
  menuItemId?: string;

  @IsNumber()
  quantity: number;

  @IsNumber()
  unitPriceInCents: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ValidateCouponItemModifierDto)
  @IsOptional()
  modifiers?: ValidateCouponItemModifierDto[];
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
