import { IsString, IsNotEmpty, IsArray, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { UserTag } from 'src/generated/prisma/enums';

export class CreateUserDto {
  /** User's unique identifier (from Clerk) */
  @IsString()
  @IsNotEmpty()
  id: string;

  /** User's tags */
  @ApiProperty({ enum: UserTag, isArray: true })
  @IsArray()
  @IsOptional()
  tags?: UserTag[];
}
