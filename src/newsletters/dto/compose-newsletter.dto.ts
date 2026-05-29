import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class ComposeNewsletterDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  prompt: string;

  @IsOptional()
  @IsString()
  priorDraftId?: string;
}
