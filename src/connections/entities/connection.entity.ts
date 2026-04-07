import { ApiProperty } from '@nestjs/swagger';
import { type Prisma, type ConnectionType } from 'src/generated/prisma/client';

export class Connection {
  id: string;
  name: string;
  restaurantId: string;

  @ApiProperty({ enum: ['square', 'toast', 'clover', 'lightspeed', 'manual'] })
  type: ConnectionType;

  @ApiProperty({ type: Object, nullable: true })
  config: Prisma.JsonValue;

  isActive: boolean;

  @ApiProperty({ type: String, nullable: true })
  lastSyncAt: string | null;

  @ApiProperty({ type: String, nullable: true })
  lastSyncError: string | null;

  createdAt: Date;
  updatedAt: Date;
}

export class ConfigField {
  key: string;
  label: string;

  @ApiProperty({ enum: ['string', 'number', 'boolean'] })
  type: string;

  required: boolean;

  @ApiProperty({ required: false })
  sensitive?: boolean;

  @ApiProperty({ type: Object, required: false })
  default?: unknown;

  @ApiProperty({ required: false })
  description?: string;
}

export class ConfigSchema {
  type: string;
  name: string;
  description: string;

  @ApiProperty({ type: [ConfigField] })
  fields: ConfigField[];
}

export class TestConnectionResult {
  success: boolean;
  message: string;
}

export class ValidationResult {
  valid: boolean;

  @ApiProperty({ type: [String] })
  errors: string[];
}
