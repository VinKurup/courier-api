import { IsOptional } from 'class-validator';

export class FindOperatorsDto {
  /** Number of records to skip */
  @IsOptional()
  skip?: string;

  /** Number of records to take */
  @IsOptional()
  take?: string;

  /** Cursor for pagination (operator ID) */
  @IsOptional()
  cursor?: string;

  /** Search by name or email */
  @IsOptional()
  search?: string;

  /**
   * Filter by tags. Comma-separated.
   * @example DEFAULT,POWER
   */
  @IsOptional()
  tags?: string;

  /**
   * Multi-sort: prefix with - for desc.
   * @example name,-createdAt
   */
  @IsOptional()
  sort?: string;
}
