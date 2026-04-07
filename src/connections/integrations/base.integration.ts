import { Logger } from '@nestjs/common';
import { type PrismaService } from 'src/prisma/prisma.service';
import {
  type ConfigSchema,
  type TestConnectionResult,
  type ValidationResult,
} from '../entities/connection.entity';
import { type Connection } from 'src/generated/prisma/client';

/** The contract every POS integration implements. */
export interface Integration {
  readonly configSchema: ConfigSchema;
  syncMenu(connection: Connection, prisma: PrismaService): Promise<void>;
  syncOrders(connection: Connection, prisma: PrismaService, since: Date): Promise<void>;
  pushOrder(connection: Connection, orderId: string, prisma: PrismaService): Promise<string | null>;
  testConnection(config: Record<string, unknown>): Promise<TestConnectionResult>;
  validateConfig(config: Record<string, unknown>): ValidationResult;
}

/**
 * Base class for restaurant POS integrations. Provides:
 * - Generic config validation against configSchema.fields
 * - "Validate before test" pattern
 * - Logger per subclass
 *
 * Subclasses must:
 * - Set `configSchema` with their type, name, description, fields
 * - Implement `syncMenu()` — fetch menu data from POS and upsert into canonical tables
 * - Implement `syncOrders()` — fetch orders since a given date
 * - Implement `pushOrder()` — send an order to the POS (returns external ID)
 * - Implement `doTestConnection()` — the live connection test (config is pre-validated)
 */
export abstract class BaseIntegration implements Integration {
  protected readonly logger = new Logger(this.constructor.name);

  abstract readonly configSchema: ConfigSchema;

  abstract syncMenu(connection: Connection, prisma: PrismaService): Promise<void>;
  abstract syncOrders(connection: Connection, prisma: PrismaService, since: Date): Promise<void>;
  abstract pushOrder(connection: Connection, orderId: string, prisma: PrismaService): Promise<string | null>;

  /** Override this — called after config validation passes. Do the actual API test here. */
  protected abstract doTestConnection(config: Record<string, unknown>): Promise<TestConnectionResult>;

  /** Generic validation against configSchema.fields. Override to add custom checks. */
  validateConfig(config: Record<string, unknown>): ValidationResult {
    const errors: string[] = [];
    for (const field of this.configSchema.fields) {
      const value = config[field.key];
      if (field.required && (value === undefined || value === null || value === '')) {
        errors.push(`Missing required field: ${field.key}`);
      }
      if (value !== undefined && value !== null) {
        if (field.type === 'number' && typeof value !== 'number') {
          errors.push(`${field.key} must be a number`);
        }
        if (field.type === 'string' && typeof value !== 'string') {
          errors.push(`${field.key} must be a string`);
        }
        if (field.type === 'boolean' && typeof value !== 'boolean') {
          errors.push(`${field.key} must be a boolean`);
        }
      }
    }

    return { valid: errors.length === 0, errors };
  }

  /** Validates config, then calls doTestConnection() if valid. */
  async testConnection(config: Record<string, unknown>): Promise<TestConnectionResult> {
    const validation = this.validateConfig(config);
    if (!validation.valid) {
      return { success: false, message: validation.errors.join('; ') };
    }
    return this.doTestConnection(config);
  }
}
