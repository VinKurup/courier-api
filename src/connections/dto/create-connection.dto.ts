import { IsString, IsNotEmpty, IsOptional, IsObject, IsEnum } from 'class-validator';
import { ConnectionType } from 'src/generated/prisma/client';

export class CreateConnectionDto {
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsString()
  @IsNotEmpty()
  restaurantId: string;

  @IsEnum(ConnectionType)
  type: ConnectionType;

  @IsObject()
  @IsOptional()
  config?: Record<string, unknown>;
}
