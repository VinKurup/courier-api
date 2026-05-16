import { IsString, Matches, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';

export class AvailabilityQueryDto {
  // YYYY-MM-DD in the restaurant's local timezone
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  partySize: number;
}
