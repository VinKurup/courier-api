import { IsNotEmpty, IsString } from 'class-validator';

export class ConfirmLoyaltyDraftDto {
  @IsString()
  @IsNotEmpty()
  draftId: string;
}
