import { IsBoolean, IsEnum, IsInt, IsOptional, IsString, MaxLength, Min, Max } from 'class-validator';
import { LoyaltyEarnMode } from 'src/generated/prisma/client';

export class UpdateLoyaltyProgramDto {
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsEnum(LoyaltyEarnMode)
  earnMode?: LoyaltyEarnMode;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  earnRatePointsPerDollar?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  earnPointsPerOrder?: number;
}
