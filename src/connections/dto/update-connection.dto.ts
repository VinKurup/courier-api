import { IsString, IsOptional, IsObject, IsEnum } from 'class-validator';
import { ConnectionType } from 'src/generated/prisma/client';

export class UpdateConnectionDto {
  @IsString()
  @IsOptional()
  name?: string;

  @IsEnum(ConnectionType)
  @IsOptional()
  type?: ConnectionType;

  @IsObject()
  @IsOptional()
  config?: Record<string, unknown>;
}
