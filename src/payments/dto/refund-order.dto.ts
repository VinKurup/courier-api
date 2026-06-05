import { IsInt, IsOptional, IsPositive, IsString, IsUUID, MaxLength } from 'class-validator';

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

  /**
   * Idempotency key for this refund attempt. The dashboard generates one UUID
   * per refund submit and keeps it stable across retries, so a retried click
   * reuses the key and Stripe dedups instead of issuing a second refund.
   */
  @IsUUID()
  @IsOptional()
  idempotencyKey?: string;
}
