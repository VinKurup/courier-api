import { ApiProperty } from '@nestjs/swagger';
import { Paginated } from 'src/common/paginated.entity';
import { Prisma } from 'src/generated/prisma/client';

export class Organization {
  /** Organization's unique identifier (from Clerk) */
  id: string;

  /** Brand profile (theme, colors, font) */
  @ApiProperty({ nullable: true })
  brandProfile: Prisma.JsonValue | null;

  /** Assets (logoUrl, etc.) */
  @ApiProperty({ nullable: true })
  assets: Prisma.JsonValue | null;

  /** Free-text instructions for the agent */
  @ApiProperty({ nullable: true })
  agentRules: string | null;

  createdAt: Date;
  updatedAt: Date;
}

export class PaginatedOrganizations extends Paginated(Organization) {}
