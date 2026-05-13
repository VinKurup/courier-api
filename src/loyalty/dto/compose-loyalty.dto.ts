import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class ComposeLoyaltyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  prompt: string;
}
