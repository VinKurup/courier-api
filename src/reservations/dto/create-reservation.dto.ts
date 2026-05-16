import {
  IsString,
  IsNotEmpty,
  IsInt,
  Min,
  Max,
  IsISO8601,
  IsOptional,
  IsEmail,
} from 'class-validator';

/**
 * Shared by operator (staff manual entry) and public storefront booking.
 * `reservedAt` is an ISO8601 timestamp; clients are responsible for converting
 * the picked local date+time in the restaurant's timezone to an absolute
 * instant. The API rejects past times.
 */
export class CreateReservationDto {
  @IsInt()
  @Min(1)
  @Max(50)
  partySize: number;

  @IsISO8601()
  reservedAt: string;

  @IsString()
  @IsNotEmpty()
  customerName: string;

  @IsString()
  @IsNotEmpty()
  customerPhone: string;

  @IsEmail()
  @IsOptional()
  customerEmail?: string;

  @IsString()
  @IsOptional()
  notes?: string;

  // Operator override of restaurant's default turn time (minutes).
  // Public storefront callers should leave this unset.
  @IsInt()
  @Min(15)
  @Max(480)
  @IsOptional()
  durationMinutes?: number;
}
