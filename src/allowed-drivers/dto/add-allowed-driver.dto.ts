import { IsEmail } from 'class-validator';

export class AddAllowedDriverDto {
  @IsEmail()
  email: string;
}
