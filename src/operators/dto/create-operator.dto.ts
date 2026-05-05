import { IsString, IsNotEmpty, IsArray, IsOptional } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { OperatorTag } from 'src/generated/prisma/enums';

export class CreateOperatorDto {
  /** Operator's unique identifier (from Clerk) */
  @IsString()
  @IsNotEmpty()
  id: string;

  /** Operator's tags */
  @ApiProperty({ enum: OperatorTag, isArray: true })
  @IsArray()
  @IsOptional()
  tags?: OperatorTag[];
}
