import { ApiHideProperty } from '@nestjs/swagger';

export class ApiKey {
  /** API key ID */
  id: string;

  /** Masked key prefix for display (e.g. "sk_a1b2...") */
  prefix: string;

  /** Organization this key belongs to */
  organizationId: string;

  /** Set for POS keys: the one restaurant the key works for. Null = full admin key. */
  restaurantId: string | null;

  /** User who created this key */
  createdById: string;

  /** When the key was created */
  createdAt: Date;

  @ApiHideProperty() hashedKey: string;
  updatedAt: Date;
}

export class ApiKeyCreated extends ApiKey {
  /** The full raw API key. Only returned once at creation time. */
  rawKey: string;
}
