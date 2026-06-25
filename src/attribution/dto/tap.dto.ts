import { IsNotEmpty, IsString } from 'class-validator';

export class TapDto {
  @IsString()
  @IsNotEmpty()
  token: string;
}
