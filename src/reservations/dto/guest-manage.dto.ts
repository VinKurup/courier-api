import { IsString, IsNotEmpty, IsInt, Min, Max, IsISO8601 } from 'class-validator';

/** Body for guest self-serve actions. `t` is the signed token from the emailed manage link. */
export class GuestTokenDto {
  @IsString()
  @IsNotEmpty()
  t: string;
}

export class GuestRescheduleDto extends GuestTokenDto {
  @IsInt()
  @Min(1)
  @Max(50)
  partySize: number;

  @IsISO8601()
  reservedAt: string;
}
