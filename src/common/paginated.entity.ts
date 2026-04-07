import { Type } from 'class-transformer';
import { ApiProperty } from '@nestjs/swagger';

type Constructor<T = object> = new (...args: unknown[]) => T;

export function Paginated<T>(classRef: Constructor<T>) {
  class PaginatedResult {
    @ApiProperty({ type: [classRef] })
    @Type(() => classRef)
    data: T[];

    rowCount: number;
  }
  return PaginatedResult as Constructor<PaginatedResult>;
}
