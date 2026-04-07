import { IsString, IsNotEmpty } from 'class-validator';

export class CreateOrganizationDto {
  /** Organization's unique identifier (from Clerk) */
  @IsString()
  @IsNotEmpty()
  id: string;
}
