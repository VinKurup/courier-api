import { IsInt, IsOptional, IsPositive, IsString, MaxLength } from 'class-validator';

export class RefundOrderDto {
  /**
   * Amount to refund, in cents. Omit to refund the full remaining balance.
   * Must not exceed what's left unrefunded on the order (validated server-side).
   */
  @IsInt()
  @IsPositive()
  @IsOptional()
  amountInCents?: number;

  /** Operator-supplied reason, stored on the order for the audit trail. */
  @IsString()
  @IsOptional()
  @MaxLength(500)
  reason?: string;
}
