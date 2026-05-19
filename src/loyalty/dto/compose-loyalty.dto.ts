import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class ComposeLoyaltyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  prompt: string;

  /**
   * When set, the composer carries the prior draft into the LLM prompt so
   * tweaks ("remove the pizza reward", "switch to 1 pt per order") preserve
   * the fields the operator didn't mention.
   */
  @IsOptional()
  @IsString()
  priorDraftId?: string;
}
