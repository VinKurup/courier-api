import { ApiProperty } from '@nestjs/swagger';
import { UserTag } from 'src/generated/prisma/enums';

export class Me {
  /** User's unique identifier */
  id: string;

  /** User's tags */
  @ApiProperty({ enum: UserTag, isArray: true })
  tags: UserTag[];

  /** Active organization ID (from Clerk JWT) */
  organizationId: string;

  /** User's role in the active organization (e.g. "org:admin", "org:member") */
  role: string;

  /** Active plan slug (e.g. "free_org", "pro_org") */
  @ApiProperty({ type: String })
  plan: string;

  createdAt: Date;
  updatedAt: Date;
}
