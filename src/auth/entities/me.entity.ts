import { ApiProperty } from '@nestjs/swagger';
import { OperatorTag } from 'src/generated/prisma/enums';

export class Me {
  /** Operator's unique identifier */
  id: string;

  /** Operator's tags */
  @ApiProperty({ enum: OperatorTag, isArray: true })
  tags: OperatorTag[];

  /** Active organization ID (from Clerk JWT) */
  organizationId: string;

  /** Operator's role in the active organization (e.g. "org:admin", "org:member") */
  role: string;

  /** Active plan slug (e.g. "free_org", "pro_org") */
  @ApiProperty({ type: String })
  plan: string;

  createdAt: Date;
  updatedAt: Date;
}
