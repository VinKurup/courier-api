import { ApiProperty } from '@nestjs/swagger';
import { OperatorTag } from 'src/generated/prisma/enums';
import { Paginated } from 'src/common/paginated.entity';

export class Operator {
  /** Operator's unique identifier */
  id: string;

  /** Operator's tags */
  @ApiProperty({ enum: OperatorTag, isArray: true })
  tags: OperatorTag[];

  createdAt: Date;
  updatedAt: Date;
}

export class PaginatedOperators extends Paginated(Operator) {}
