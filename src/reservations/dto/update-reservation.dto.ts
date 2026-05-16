import { IsEnum, IsOptional, IsString, IsInt, Min, Max, IsISO8601 } from 'class-validator';
import { ReservationStatus } from 'src/generated/prisma/client';

export class UpdateReservationDto {
  @IsEnum(ReservationStatus)
  @IsOptional()
  status?: ReservationStatus;

  @IsString()
  @IsOptional()
  tableId?: string | null;

  @IsString()
  @IsOptional()
  notes?: string;

  @IsString()
  @IsOptional()
  cancellationReason?: string;

  @IsISO8601()
  @IsOptional()
  reservedAt?: string;

  @IsInt()
  @Min(1)
  @Max(50)
  @IsOptional()
  partySize?: number;

  @IsInt()
  @Min(15)
  @Max(480)
  @IsOptional()
  durationMinutes?: number;
}
