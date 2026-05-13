import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min, Max } from 'class-validator';

export class UpdateLoyaltyProgramDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  earnRatePointsPerDollar?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  redemptionRateCentsPerPoint?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100000)
  minRedemptionPoints?: number;
}
