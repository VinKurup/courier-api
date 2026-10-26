import { IsString, IsNotEmpty, IsInt, Min, Max, IsOptional, IsArray, IsBoolean, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class ReservationBucketDto {
  @IsString()
  @IsOptional()
  id?: string;

  @IsString()
  @IsNotEmpty()
  label: string;

  @IsInt()
  @Min(1)
  @Max(50)
  minPartySize: number;

  @IsInt()
  @Min(1)
  @Max(50)
  maxPartySize: number;

  @IsInt()
  @Min(1)
  @Max(1000)
  capacityPerWindow: number;

  @IsInt()
  @IsOptional()
  sortOrder?: number;
}

/**
 * Single replace-all payload — operator submits the full bucket list and the
 * service does a diff. Keeps overlap validation in one place and avoids
 * temporarily-invalid bucket sets while editing.
 */
export class ReplaceBucketsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ReservationBucketDto)
  buckets: ReservationBucketDto[];
}

export class ComposeReservationSettingsDto {
  @IsString()
  @IsNotEmpty()
  prompt: string;
}

export class UpdateReservationSettingsDto {
  @IsInt()
  @Min(5)
  @Max(240)
  @IsOptional()
  reservationWindowMinutes?: number;

  @IsInt()
  @Min(15)
  @Max(480)
  @IsOptional()
  defaultTurnTimeMinutes?: number;

  @IsInt()
  @Min(0)
  @Max(1440)
  @IsOptional()
  reservationCutoffMinutes?: number;

  @IsBoolean()
  @IsOptional()
  acceptsReservations?: boolean;
}
