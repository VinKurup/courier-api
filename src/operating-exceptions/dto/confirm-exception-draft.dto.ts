import { IsString, IsNotEmpty } from 'class-validator';

export class ConfirmExceptionDraftDto {
  @IsString()
  @IsNotEmpty()
  draftId: string;
}
