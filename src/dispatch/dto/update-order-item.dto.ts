import { IsInt, IsOptional, IsPositive, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

export class UpdateOrderItemDto {
  /**
   * New quantity. Must be > 0 and ≤ current quantity (additions create a new
   * charge against an already-captured PaymentIntent, which we don't support
   * yet — operator should ring up an add as a separate order).
   */
  @IsInt()
  @IsPositive()
  @IsOptional()
  quantity?: number;

  /** Pass an empty string or null to clear the existing note. */
  @IsString()
  @IsOptional()
  @MaxLength(1000)
  @ValidateIf((_o, value) => value !== null)
  notes?: string | null;

  /** Operator-supplied reason; required for the audit row. */
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;
}
