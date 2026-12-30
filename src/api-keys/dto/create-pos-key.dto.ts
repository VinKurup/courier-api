import { IsNotEmpty, IsString } from 'class-validator';

export class CreatePosKeyDto {
  @IsString()
  @IsNotEmpty()
  restaurantId: string;
}
