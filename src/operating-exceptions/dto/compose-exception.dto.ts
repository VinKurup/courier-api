import { IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';

export class ComposeExceptionDto {
  /** Restaurant whose hours the exception applies to. */
  @IsString()
  @IsNotEmpty()
  restaurantId: string;

  /** Operator's plain-English description of the exception. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  prompt: string;

  /** If set, the composer treats this as a tweak of an existing draft. */
  @IsOptional()
  @IsString()
  priorDraftId?: string;
}
