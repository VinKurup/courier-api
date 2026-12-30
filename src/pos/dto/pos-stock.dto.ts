import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsRFC3339,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

class PosOutOfStock {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  id: string;

  /** Back in stock by itself at this time. Null = until the POS sends a list without it. */
  @ValidateIf((entry: PosOutOfStock) => entry.until !== null)
  @IsRFC3339()
  until: string | null;
}

export class PosStockDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosOutOfStock)
  dishes: PosOutOfStock[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PosOutOfStock)
  options: PosOutOfStock[];
}

export class PosOrderingDto {
  @IsBoolean()
  accepting: boolean;

  /** At most a day: orders are for pickup on the same day. */
  @IsInt()
  @Min(0)
  @Max(1440)
  minPickupMinutes: number;
}
