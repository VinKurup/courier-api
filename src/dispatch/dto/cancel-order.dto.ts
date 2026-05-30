import { IsIn, IsInt, IsOptional, IsPositive, IsString, MaxLength, MinLength } from 'class-validator';

export class CancelOrderDto {
  /** Operator-supplied reason; required so the audit row is meaningful. */
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  reason!: string;

  /**
   * 'full'    — refund the remaining balance (default for online-paid orders).
   * 'partial' — refund exactly refundAmountInCents.
   * 'none'    — don't touch Stripe (IN_STORE, comped, or operator handling
   *             the refund out-of-band).
   * Silently no-ops if the order isn't Stripe-refundable.
   */
  @IsIn(['full', 'partial', 'none'])
  refundMode!: 'full' | 'partial' | 'none';

  /** Required when refundMode === 'partial'. Validated server-side. */
  @IsInt()
  @IsPositive()
  @IsOptional()
  refundAmountInCents?: number;
}
