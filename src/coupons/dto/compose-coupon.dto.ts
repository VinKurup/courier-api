import { IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';

export class ComposeCouponDto {
  /** Operator's plain-English description of the promo. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  prompt: string;

  /**
   * If set, the composer treats this call as a "tweak" of an existing draft
   * (the prior draft's fields are sent as context to the LLM). The new draft
   * inherits the prior draft's `updateOfCouponId` if any.
   */
  @IsOptional()
  @IsString()
  priorDraftId?: string;
}
