import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { DayOfWeek } from 'src/generated/prisma/client';

const TIME_24H = /^([01]\d|2[0-3]):[0-5]\d$/;

export class OperatingHourInput {
  @IsEnum(DayOfWeek)
  dayOfWeek: DayOfWeek;

  @IsString()
  @Matches(TIME_24H, { message: 'openTime must be HH:MM (24h)' })
  openTime: string;

  @IsString()
  @Matches(TIME_24H, { message: 'closeTime must be HH:MM (24h)' })
  closeTime: string;

  @IsOptional()
  @IsBoolean()
  isDelivery?: boolean;

  @IsOptional()
  @IsBoolean()
  isPickup?: boolean;

  @IsOptional()
  @IsBoolean()
  isDineIn?: boolean;
}

/**
 * Bulk-replace weekly hours. The service deletes all existing OperatingHour
 * rows for the restaurant and creates the supplied set inside one transaction.
 * Days the operator wants "closed" are simply omitted.
 */
export class SetOperatingHoursDto {
  @IsArray()
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => OperatingHourInput)
  hours: OperatingHourInput[];
}

export class CreateOperatingExceptionDto {
  /** Restaurant-local date "YYYY-MM-DD". */
  @IsDateString()
  date: string;

  @IsBoolean()
  isClosed: boolean;

  @IsOptional()
  @IsString()
  @Matches(TIME_24H, { message: 'openTime must be HH:MM (24h)' })
  openTime?: string;

  @IsOptional()
  @IsString()
  @Matches(TIME_24H, { message: 'closeTime must be HH:MM (24h)' })
  closeTime?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  reason?: string;
}
