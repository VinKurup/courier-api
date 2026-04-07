import { ApiProperty } from '@nestjs/swagger';
import { UserTag } from 'src/generated/prisma/enums';
import { Paginated } from 'src/common/paginated.entity';

export class User {
  /** User's unique identifier */
  id: string;

  /** User's tags */
  @ApiProperty({ enum: UserTag, isArray: true })
  tags: UserTag[];

  createdAt: Date;
  updatedAt: Date;
}

export class PaginatedUsers extends Paginated(User) {}
