import { IsString, IsNotEmpty } from 'class-validator';

export class ConfirmCouponDraftDto {
  /** ID of the cached draft produced by the agent's CreateCouponDraft / UpdateCouponDraft tool. */
  @IsString()
  @IsNotEmpty()
  draftId: string;
}
