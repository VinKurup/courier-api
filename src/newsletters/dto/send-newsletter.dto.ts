import { IsNotEmpty, IsString } from 'class-validator';

export class SendNewsletterDto {
  @IsString()
  @IsNotEmpty()
  draftId: string;
}
